import { z } from 'zod'
import { CHAT_TYPES } from '../chat-type'
import { firstStepSchema } from './first-steps'
import { booleanQueryParam, sessionModelField } from './primitives'
import { tagListSchema } from './tags'

export const CONVERSATION_TITLE_MAX_LENGTH = 200
// Chat turns are capped separately from object comments (COMMENT_MAX_LENGTH in events.ts).
export const MESSAGE_MAX_LENGTH = 8000
export const MAX_CONVERSATION_PARTICIPANTS = 50
export const MESSAGE_MAX_ATTACHMENTS = 30
// A design round's files listed on its chat message keep the older, smaller limit.
export const ROUND_MESSAGE_MAX_ATTACHMENTS = 10
export const MESSAGE_MAX_MENTIONS = 50
export const MESSAGE_MAX_CONTEXT_ITEMS = 20

export const messageAttachmentSchema = z.object({
	file_id: z.string().uuid(),
	name: z.string().optional(),
	mime_type: z.string().optional(),
	size_bytes: z.number().int().nonnegative().optional(),
})

export const messageContextObjectSchema = z.object({
	id: z.string().uuid(),
	title: z.string().max(500).optional(),
	type: z.string().max(50).optional(),
})

export const messageContextNotificationSchema = z.object({
	id: z.string().uuid(),
	title: z.string().max(500).optional(),
})

/**
 * Set by the backend on a message auto-posted from an agent's end-of-turn
 * final output (apps/dev/src/services/interactive-turn-finalizer.ts).
 * Never accepted from a client — the POST /messages route strips it.
 */
export const messageFinalOutputSchema = z.object({
	/**
	 * sha256 of the raw stream-json result line. Backs a partial unique index
	 * on messages so a Docker log replay (`tail: 'all'` on reconnect) cannot
	 * re-post turns that were already delivered.
	 */
	dedupe_key: z.string().min(1).max(64),
	/** The conversation message whose turn produced this output, if resolvable. */
	message_id: z.number().int().nullable().optional(),
	/**
	 * The `result` envelope carried no text, so the reply was recovered from the
	 * turn's last `assistant` text line instead. Kept as a marker because that
	 * fallback can surface mid-turn narration rather than a deliberate reply —
	 * it makes the over-eager cases findable without hunting through logs.
	 */
	recovered: z.boolean().optional(),
	/**
	 * Copied in from a background run when it was opened as a chat, not posted live. Its
	 * thinking and tool calls are read back from that run's own log (`messages.session_id`).
	 */
	backfilled: z.boolean().optional(),
	is_error: z.boolean().optional(),
	/**
	 * How a failed turn (`is_error`) was read: 'transient' means the model API
	 * blipped and the turn was replayed, 'permanent' means no replay would have
	 * helped (credentials, credit, a malformed request). See
	 * apps/dev/src/lib/turn-error-classifier.ts.
	 */
	error_kind: z.enum(['transient', 'permanent']).optional(),
	/** The provider's own error text for a permanent failure; the message body stays plain. */
	error_detail: z.string().max(4000).optional(),
	/** Replays spent before giving up on a transient failure. */
	retries: z.number().int().min(0).max(10).optional(),
	/**
	 * Why a transient failure was reported instead of replayed:
	 * 'unavailable' — the turn's opening envelope could not be recovered;
	 * 'undeliverable' — the replay could not reach the CLI (session gone);
	 * 'unanswered' — the replay was written but the turn never produced a
	 * result envelope, so the CLI is presumed wedged on stdin.
	 */
	retry: z.enum(['unavailable', 'undeliverable', 'unanswered']).optional(),
	/**
	 * Set when the turn ended by writing its tool calls out as text rather than
	 * making them (apps/dev/src/lib/pseudo-tool-call.ts). A separate axis from
	 * `error_kind`, which says whether a replay could have helped: without this
	 * marker these notices are indistinguishable from model-API failures, and
	 * anything querying for those over-counts.
	 */
	pseudo_tool_calls: z
		.object({
			occurrences: z.number().int().min(0),
			tags: z.array(z.string().max(64)).max(20),
			nudges: z.number().int().min(0).max(10),
		})
		.optional(),
	/**
	 * Set when the turn ended because the model returned an empty completion
	 * (no reply, no tool call) and retrying did not produce one. A separate axis
	 * from `error_kind` and `pseudo_tool_calls`: nothing was wrong with the API
	 * call and nothing was written as text, the model simply said nothing.
	 * `attempts` counts the extra asks after the CLI's own nudge; `model` is the
	 * one the session runs on and `fallback_model` the one tried last, if any.
	 */
	empty_completion: z
		.object({
			attempts: z.number().int().min(0).max(10),
			model: z.string().max(128).nullable(),
			fallback_model: z.string().max(128).optional(),
		})
		.optional(),
	subtype: z.string().max(64).optional(),
	/** Set when the agent's output exceeded MESSAGE_MAX_LENGTH and was cut. */
	truncated: z.boolean().optional(),
})

export const MESSAGE_MAX_QUESTIONS = 4
export const MESSAGE_MAX_QUESTION_OPTIONS = 4

/**
 * One question an agent asked the human mid-turn, mirroring the shape of the
 * Claude Code AskUserQuestion tool input so the hook that intercepts it can
 * forward the payload without reshaping it.
 */
export const messageQuestionItemSchema = z.object({
	question: z.string().min(1).max(1000),
	/** Short chip label for the question, e.g. 'Spotify access'. */
	header: z.string().min(1).max(24),
	multi_select: z.boolean().default(false),
	options: z
		.array(
			z.object({
				label: z.string().min(1).max(200),
				description: z.string().max(1000).optional(),
			}),
		)
		.min(2)
		.max(MESSAGE_MAX_QUESTION_OPTIONS),
})

/**
 * Set by the backend when an agent in a chat calls AskUserQuestion, which the
 * headless CLI cannot render on its own (see
 * docker/agent-base/hooks/ask-user-question.sh). Never accepted from a client —
 * the POST /messages route strips it, so a forged message cannot put words in
 * an agent's mouth as an official prompt.
 *
 * The message's `content` carries the same questions as plain markdown, so a
 * reader that knows nothing about this metadata (notifications, digests, the
 * MCP conversation tools) still shows something sensible.
 */
export const messageQuestionSchema = z.object({
	/** The session whose turn asked. Ties the answer back to the right agent. */
	session_id: z.string().uuid(),
	questions: z.array(messageQuestionItemSchema).min(1).max(MESSAGE_MAX_QUESTIONS),
	/**
	 * The asking session is a helper another agent started, not a participant of
	 * this chat: the answer goes to that session's input, not to the chat's agents.
	 */
	reply_to_session: z.boolean().optional(),
	/**
	 * Where the ask route put this question: the asking session's own chat, the chat a helper
	 * was started from, or the asking agent's master chat with the person. Backend-owned;
	 * the delivery readout is one query on this field.
	 */
	routed_to: z.enum(['session_chat', 'helper_chat', 'master']).optional(),
})

/**
 * Set on the human's reply to a `question` message. Unlike `question` this IS
 * client-supplied — the frontend posts it when the human picks chips — so it
 * carries no authority beyond letting the UI pair an answer to its question.
 */
export const messageQuestionAnswerSchema = z.object({
	/** `messages.id` of the question being answered. */
	question_message_id: z.number().int().positive(),
	answers: z
		.array(
			z.object({
				header: z.string().min(1).max(24),
				selected: z.array(z.string().min(1).max(200)).min(1).max(MESSAGE_MAX_QUESTION_OPTIONS),
			}),
		)
		.min(1)
		.max(MESSAGE_MAX_QUESTIONS),
})

/**
 * Set on a card a helper put in the chat it was started from. The helper is not in that
 * chat, so the answer goes to its session, not to the chat's agents.
 */
// A function, not a shared schema: one instance reused in several places is emitted as a $ref in
// the JSON schema of a tool that embeds the metadata (post_conversation_message), which tool
// schemas must not contain (tool-schemas-no-ref.test.ts).
const replyToSessionSchema = () => z.boolean().optional()

/**
 * Set by the backend when an agent in a chat calls `connect_integration`: the
 * chat renders a Connect card (button for OAuth providers, key input for
 * API-key providers) instead of the agent pasting a URL. Never accepted from a
 * client — the POST /messages route strips it, same as `question`.
 *
 * Only the provider name is stored. The card reads live integration status, so
 * it flips to "Connected" by itself and never shows a stale state on scrollback.
 */
export const messageIntegrationConnectSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** Provider name as listed by `GET /api/integrations/providers`, e.g. 'linear'. */
	provider: z.string().min(1).max(100),
})

/**
 * Backend-owned marker for a message the server put in a chat on its own
 * (nobody typed it). One object, no closed enum and no discriminated union, so
 * a new kind never needs a schema change. kind is a plain string; the proactive
 * capability note uses kind 'proactive' with a reason and a dedupe_key.
 */
export const messageDeliverySchema = z.object({
	kind: z.string().min(1).max(40),
	version: z.number().int().positive().optional(),
	reason: z.string().min(1).max(80).optional(),
	dedupe_key: z.string().min(1).max(200).optional(),
	object_id: z.string().uuid().optional(),
	comment_event_id: z.number().int().positive().optional(),
})

/**
 * One first-step button in an agent intro. The same shape and rules as the
 * creator's first_steps on create (firstStepSchema), so what is stored is held to
 * the rule it was accepted under: a send step's prompt equals its label.
 */
export const suggestedStepSchema = firstStepSchema
export const suggestedStepsSchema = z.array(suggestedStepSchema).min(1).max(4)

/** A tool the job needs: the provider name only. Status is read live, never stored. */
export const neededToolSchema = z.object({ provider: z.string().min(1).max(100) })
export const neededToolsSchema = z.array(neededToolSchema).min(1).max(3)

/**
 * Set on the person's message when it came from tapping a send step. Client-
 * supplied, so it carries no authority; it only lets tap-to-start be counted
 * from saved messages.
 */
export const fromSuggestedStepSchema = z.object({
	/** messages.id of the intro the step was on. */
	intro_message_id: z.number().int(),
	index: z.number().int().min(0).max(3),
})

/** Where a chat was started from, when the client says so. Today only the iPhone share sheet. */
export const startedFromSchema = z.enum(['share'])

/** What an agent can ask the human to put into the Keychain from a chat card. */
export const KEYCHAIN_REQUEST_KINDS = ['api_key', 'login'] as const
export type KeychainRequestKind = (typeof KEYCHAIN_REQUEST_KINDS)[number]

/**
 * An agent's request for a credential, shown as a Keychain card in the chat instead of
 * the agent asking for it in plain text. Never accepted from a client. Holds no secret
 * and never can: the human types the value into the card, which sends it straight to
 * the vault, so it never passes through the agent or this message.
 */
export const messageKeychainRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	kind: z.enum(KEYCHAIN_REQUEST_KINDS),
	/** A name for the credential the card pre-fills, e.g. "e-conomic". */
	suggested_name: z.string().min(1).max(80).optional(),
	/** One line on what the credential is for, shown on the card. */
	hint: z.string().min(1).max(300).optional(),
	/** The agents the asker said will use it, resolved by the server. Shown ticked on the card. */
	target_agents: z
		.array(z.object({ id: z.string().uuid(), name: z.string() }))
		.max(10)
		.optional(),
})

/**
 * An agent's request to use a credential that already exists in the Keychain, shown as a
 * card with Allow / Not now. Never accepted from a client. Holds no secret: the card only
 * names the credential, and allowing it grants the agent access on the server.
 */
export const messageKeychainAccessRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** The credential being asked for. */
	integration_id: z.string().uuid(),
	/** Its name as the person knows it, e.g. "Stripe". */
	credential_name: z.string().min(1).max(80),
	kind: z.enum(KEYCHAIN_REQUEST_KINDS),
	/** One line on what the agent needs it for. */
	hint: z.string().min(1).max(300).optional(),
})

/** The levels an agent can ask for on an integration that is already connected. */
export const INTEGRATION_ACCESS_REQUEST_LEVELS = ['read', 'draft', 'read_write'] as const
export type IntegrationAccessRequestLevel = (typeof INTEGRATION_ACCESS_REQUEST_LEVELS)[number]

/**
 * An agent's request for more access to an integration that is connected but not allowed for
 * it, shown as a card with Allow / Not now. Never accepted from a client. The card only names
 * the integration and the level the agent asked for: allowing it is the person's own call to
 * the server, which sets the same per-agent access as Settings → Integrations.
 */
export const messageIntegrationAccessRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** The connected integration being asked for. */
	integration_id: z.string().uuid(),
	/** Its provider name, e.g. 'slack'. */
	provider: z.string().min(1).max(100),
	/** The name the person knows it by, e.g. "Slack". */
	display_name: z.string().min(1).max(100),
	/**
	 * Which account is being connected, as a person knows it (the mailbox address for Gmail).
	 * Only set when the provider stores such an address; a card without it shows no account row.
	 * Never a provider id.
	 */
	account: z.string().min(1).max(320).optional(),
	/**
	 * The level the card shows to builds from before Draft: Read when the agent asked for Draft, since
	 * an app that does not know Draft drops a card with a level it cannot read. Read `asked_level` first.
	 */
	level: z.enum(INTEGRATION_ACCESS_REQUEST_LEVELS),
	/** The level the agent asked for. Left out on a card from before this field: then `level` is it. */
	asked_level: z.enum(INTEGRATION_ACCESS_REQUEST_LEVELS).optional(),
	/**
	 * The action groups the agent asked for (LinkedIn posts), each with the level it needs there.
	 * `level` is then the lowest level for the rest of the integration. Labels are the server's own.
	 */
	groups: z
		.array(
			z.object({
				key: z.string().min(1).max(60),
				label: z.string().min(1).max(60),
				level: z.enum(INTEGRATION_ACCESS_REQUEST_LEVELS),
			}),
		)
		.max(10)
		.optional(),
	/** One line on what the agent needs it for. */
	reason: z.string().min(1).max(300).optional(),
	/**
	 * Set by the server, never the agent, when the card can also offer "Allow in this chat" for a
	 * limited time. The text is fixed per provider; the tool is the one the refused call used.
	 */
	chat_lift: z
		.object({
			hours: z.number().int().positive(),
			text: z.string().min(1).max(500),
			tool: z.string().min(1).max(80).optional(),
		})
		.optional(),
})

/**
 * The tool server an agent wants to add, as the card shows it. Functions, not shared schemas,
 * so a tool that embeds the metadata never gets a $ref (see replyToSessionSchema).
 */
const mcpServerNameSchema = () => z.string().min(1).max(60)
const mcpServerValuesSchema = () => z.record(z.string().max(100), z.string().max(4096))
const mcpServerSecretNamesSchema = () => z.array(z.string().min(1).max(100)).max(20)

/**
 * An agent's request to add a tool (MCP) server, shown as a card with Add / Not now. Never
 * accepted from a client. Holds no secret and never can: env and header values here are the
 * ones the agent may know (a region, a Keychain reference), and the secrets the server needs
 * are only named (secret_env, secret_headers). The person types those into the card, which
 * sends them straight to the server definition, so they never pass through the agent or this
 * message. Adding it is the person's own call to POST /api/custom-mcp-servers.
 */
export const messageMcpServerRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the agent the server is given to. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** The name the person sees, e.g. "Linear". Editable on the card. */
	name: mcpServerNameSchema(),
	/** One line on what the agent needs it for. */
	hint: z.string().min(1).max(300).optional(),
	type: z.enum(['stdio', 'http']).optional(),
	command: z.string().min(1).max(512).optional(),
	args: z.array(z.string().max(2048)).max(100).optional(),
	url: z.string().min(1).max(2048).optional(),
	env: mcpServerValuesSchema().optional(),
	headers: mcpServerValuesSchema().optional(),
	/** Env var names the person must fill in, e.g. ["LINEAR_API_KEY"]. */
	secret_env: mcpServerSecretNamesSchema().optional(),
	/** Header names the person must fill in, e.g. ["Authorization"]. */
	secret_headers: mcpServerSecretNamesSchema().optional(),
})

/**
 * An agent's card asking the person who just connected an integration to pick its one owner
 * agent and set each agent's access. Never accepted from a client. Holds only names and ids:
 * the person's choices are saved by their own calls to the grants and owner routes, so an
 * agent can never widen its own access from here.
 */
export const messageIntegrationOwnerRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** The connected integration the owner is for. */
	integration_id: z.string().uuid(),
	/** Its provider name, e.g. 'slack'. */
	provider: z.string().min(1).max(100),
	/** The name the person knows it by, e.g. "Slack". */
	display_name: z.string().min(1).max(100),
	/** The person this card is for: the one who just connected it. Nobody else sees the buttons. */
	for_actor_id: z.string().uuid(),
})

/**
 * An agent's request for the person to act on the agent's own computer, shown as a card
 * in the chat. Never accepted from a client. Holds nothing sensitive: it only says what
 * the person should do. The card opens the live view of the asking agent's computer
 * (whose computer is the message's author, so it is not stored here and cannot be
 * pointed at another agent's), and its Done button hands control back by posting a
 * message.
 */
export const messageComputerRequestSchema = z.object({
	/** The session whose turn asked. Ties the card back to the right agent. */
	session_id: z.string().uuid(),
	reply_to_session: replyToSessionSchema(),
	/** What the person should do on the computer, in the agent's words. */
	task: z.string().min(1).max(500),
})

/**
 * A plan an agent attached to its message: the steps it means to take. Written by an agent
 * (never by a person, see stripServerOwnedMetadata), additive and versioned so an app that
 * does not know a version shows the message text and ignores the block. In version 1 only
 * fields are added, never renamed or removed. The message's `content` carries the same steps
 * as plain text, so a reader that knows nothing about this block still shows something sensible.
 */
export const MESSAGE_PLAN_VERSION = 1
export const MESSAGE_PLAN_MAX_STEPS = 20
export const MESSAGE_PLAN_STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped'] as const
export const messagePlanSchema = z.object({
	version: z.literal(MESSAGE_PLAN_VERSION),
	steps: z
		.array(
			z.object({
				title: z.string().min(1).max(300),
				status: z.enum(MESSAGE_PLAN_STEP_STATUSES).optional(),
			}),
		)
		.min(1)
		.max(MESSAGE_PLAN_MAX_STEPS),
})

/**
 * Where the numbers or lists in an answer came from, and how fresh they are: one name and one
 * time per source (for example "Tasks list, done in the last 7 days", as of 5 Dec 20:16). Written
 * by an agent (never by a person, see stripServerOwnedMetadata), additive and versioned like
 * messagePlanSchema. Names and times only: no message text, no query text. An answer whose agent
 * gave no source carries none, and nothing is drawn or made up for it.
 */
export const MESSAGE_SOURCES_VERSION = 1
export const MESSAGE_SOURCES_MAX_ITEMS = 5
export const messageSourcesSchema = z.object({
	version: z.literal(MESSAGE_SOURCES_VERSION),
	items: z
		.array(
			z.object({
				/** What the figures were read from, in plain words. */
				name: z.string().min(1).max(120),
				/** When that data was read (ISO 8601 with offset). */
				as_of: z.string().datetime({ offset: true }),
			}),
		)
		.min(1)
		.max(MESSAGE_SOURCES_MAX_ITEMS),
})
export type MessageSources = z.infer<typeof messageSourcesSchema>

/**
 * An agent ends its closing answer with one hidden last line that names where its figures came
 * from: <!--sources {"version":1,"items":[{"name":"...","as_of":"2026-12-05T20:16:00+01:00"}]}-->
 * The server takes that line out of the text and saves it as the message's `sources`, so the
 * reader sees clean text and an app that knows `sources` can draw a footer. Only the last line
 * counts, and only JSON in the saved shape is kept: anything else (broken, cut off halfway, too
 * long, empty) gives no sources. The line is removed either way, because it is not for people, so
 * nothing is drawn or made up. A line that is the whole answer leaves empty text. Whitespace or a
 * newline after the line is allowed: the live web text is not trimmed before it is parsed.
 */
const SOURCES_LINE = /(?:^|\n)[ \t]*<!--[ \t]*sources\b([^\n]*)(?:\n\s*)?$/

export function extractAnswerSources(text: string): {
	text: string
	sources: MessageSources | null
} {
	const match = SOURCES_LINE.exec(text)
	if (!match) return { text, sources: null }
	const stripped = text.slice(0, match.index).trimEnd()
	const payload = (match[1] ?? '').trim().replace(/-->$/, '').trim()
	try {
		const parsed = messageSourcesSchema.safeParse(JSON.parse(payload))
		return { text: stripped, sources: parsed.success ? parsed.data : null }
	} catch {
		return { text: stripped, sources: null }
	}
}

/**
 * A change an agent proposes to one field of one object (a loop is an object, so a loop
 * setting is a `metadata.<key>` field). The app shows before and after with Apply and
 * Dismiss. Apply is the normal object update (PATCH /objects/:id) made by the person, with
 * the usual permission check and event, so a forged proposal can never write anything the
 * person could not already write. See messagePlanSchema for the versioning rule.
 */
export const MESSAGE_PROPOSED_EDIT_VERSION = 1
export const PROPOSED_EDIT_FIELDS = ['title', 'content', 'status'] as const
// A function, not a shared schema, for the same reason as replyToSessionSchema: one instance
// used for both `before` and `after` would be emitted as a $ref in the tool JSON schema.
const proposedEditValueSchema = () =>
	z.union([z.string().max(MESSAGE_MAX_LENGTH), z.number(), z.boolean(), z.null()])
export const messageProposedEditSchema = z.object({
	version: z.literal(MESSAGE_PROPOSED_EDIT_VERSION),
	object_id: z.string().uuid(),
	/** 'title', 'content', 'status', or 'metadata.<key>' for a setting such as a loop's. */
	field: z.string().regex(/^(title|content|status|metadata\.[A-Za-z0-9_]{1,64})$/),
	before: proposedEditValueSchema(),
	after: proposedEditValueSchema(),
})

/**
 * The body for PATCH /objects/:id that applies a proposed edit. The one definition of what
 * Apply sends, so the update stays the normal object update.
 */
export function proposedEditToUpdate(edit: MessageProposedEdit): {
	title?: string
	content?: string
	status?: string
	metadata?: Record<string, string | number | boolean | null>
} | null {
	const { field, after } = edit
	if (field.startsWith('metadata.'))
		return { metadata: { [field.slice('metadata.'.length)]: after } }
	if (typeof after !== 'string') return null
	if (field === 'title') return { title: after }
	if (field === 'content') return { content: after }
	if (field === 'status') return { status: after }
	return null
}

/** Which card a message answers, and how: a Not now or a Done. */
export const messageCardAnswerSchema = z.object({
	message_id: z.number().int().positive(),
	outcome: z.enum(['declined', 'done']),
})

/**
 * The backend-owned blocks that make a message a request card: each one asks the person to
 * save, allow, add or do something. Only a message holding one of these can be answered.
 */
export const REQUEST_CARD_METADATA_KEYS = [
	'keychain_request',
	'keychain_access_request',
	'integration_access_request',
	'mcp_server_request',
	'computer_request',
	'integration_owner_request',
] as const
export type RequestCardMetadataKey = (typeof REQUEST_CARD_METADATA_KEYS)[number]

/**
 * Set by the backend on a request card's own message the moment the person answers it: when,
 * by whom and how. 'done' covers saved, allowed, added and finished; 'declined' is Not now. The
 * first answer wins and nothing is written for a card nobody has answered, so a client shows
 * the time and name only when this is there (an older card has none).
 *
 * Read-only for clients and deliberately not a field of messageMetadataSchema: a client never
 * sends it (stripServerOwnedMetadata drops it), so it stays out of the request schema, the
 * generated Apple client and the tool schemas. The message read returns the metadata as stored.
 */
export const messageCardResolvedSchema = z.object({
	/** When the answer was saved (ISO 8601). Not the time the card was asked. */
	at: z.string().datetime({ offset: true }),
	/** The person (or agent) whose action answered the card. */
	by_actor_id: z.string().uuid(),
	outcome: messageCardAnswerSchema.shape.outcome,
})
export type MessageCardResolved = z.infer<typeof messageCardResolvedSchema>

/**
 * A person's answer to an agent's question card, sent to the card itself instead of posted as a
 * message. Same shape as the pick a typed answer carries (messageQuestionAnswerSchema), without the
 * question id: the card is in the URL.
 */
export const answerQuestionCardSchema = z.object({
	answers: messageQuestionAnswerSchema.shape.answers,
})

/**
 * Set by the backend on a question card's own message the moment a person answers it from the card:
 * when, by whom and what they picked. The first answer wins. Read-only for clients, like
 * card_resolved: a client never sends it (stripServerOwnedMetadata drops it), so it stays out of
 * messageMetadataSchema. A question answered by a typed message has no such stamp.
 */
export const messageQuestionAnsweredSchema = z.object({
	/** When the answer was saved (ISO 8601). */
	at: z.string().datetime({ offset: true }),
	/** The person whose tap answered the card. */
	by_actor_id: z.string().uuid(),
	answers: messageQuestionAnswerSchema.shape.answers,
})
export type MessageQuestionAnswered = z.infer<typeof messageQuestionAnsweredSchema>

/**
 * The saved preview of one web address a message carries (metadata.link_previews is a list of
 * these, one per address, at most 3 per message). Written by the server after it read the page once;
 * the picture and the icon are our own copies, so a reader never contacts the site. Title and
 * description are plain text. 'none' is a page that could not be read or had nothing to show,
 * 'removed' is a preview the sender took away (the fields stay, so it can be put back).
 *
 * Backend-owned and read-only for clients, like card_resolved: a client never sends it
 * (stripServerOwnedMetadata drops it), so it stays out of messageMetadataSchema.
 */
export const LINK_PREVIEW_STATUSES = ['ready', 'none', 'removed'] as const
export const messageLinkPreviewSchema = z.object({
	url: z.string().max(2048),
	status: z.enum(LINK_PREVIEW_STATUSES),
	title: z.string().max(200).nullable(),
	description: z.string().max(300).nullable(),
	site_name: z.string().max(100).nullable(),
	/** Our copy of the page's picture (a path on this API), or null. */
	image_url: z.string().max(300).nullable(),
	/** Our copy of the site's icon (a path on this API), or null. */
	icon_url: z.string().max(300).nullable(),
})
export type MessageLinkPreview = z.infer<typeof messageLinkPreviewSchema>

/** The sender takes a preview away ('removed'), or puts it back ('ready'). */
export const setLinkPreviewRemovedSchema = z.object({
	url: z.string().min(1).max(2048),
	status: z.enum(['removed', 'ready']),
})

/**
 * Set by the backend on a message the support-chat relay copied from the other side's chat
 * (services/support-relay.ts). Its presence is the loop guard: a message that carries it is never
 * copied again. `sender_name` is the real sender's name, taken at copy time, and is what web and
 * iPhone show instead of the relay actor's name (serializeMessage reads it).
 *
 * Read-only for clients and deliberately not a field of messageMetadataSchema, like card_resolved:
 * a client never sends it (stripServerOwnedMetadata drops it), so it stays out of the request
 * schema, the generated Apple client and the tool schemas. Only the name crosses: no email, id or
 * profile of the sender.
 */
export const messageRelaySchema = z.object({
	/** Which way it was copied: a customer's text into our chat, or our text into theirs. */
	direction: z.enum(['to_team', 'to_customer']),
	/** The sender's display name as it was when the message was copied. */
	sender_name: z.string().min(1).max(200),
	/** The id of the message this one was copied from, in the other chat. */
	from_message_id: z.number().int().positive(),
})
export type MessageRelay = z.infer<typeof messageRelaySchema>

export const messageMetadataSchema = z.object({
	attachments: z.array(messageAttachmentSchema).max(MESSAGE_MAX_ATTACHMENTS).optional(),
	mentions: z.array(z.string().uuid()).max(MESSAGE_MAX_MENTIONS).optional(),
	/**
	 * Client-supplied: the model the session this message starts for an agent should run on. Only
	 * a session that this message starts takes it; an agent already running keeps its own model.
	 * A model this workspace cannot run is refused when the message is posted.
	 */
	model: sessionModelField().optional(),
	context_objects: z.array(messageContextObjectSchema).max(MESSAGE_MAX_CONTEXT_ITEMS).optional(),
	context_notifications: z
		.array(messageContextNotificationSchema)
		.max(MESSAGE_MAX_CONTEXT_ITEMS)
		.optional(),
	/**
	 * Marks how the message came to exist. Absent for anything a human typed
	 * or an agent posted via the post_conversation_message MCP tool;
	 * 'final_output' for an agent's automatically-posted end-of-turn reply;
	 * 'voice' for a transcript line written by the voice tool-proxy.
	 */
	source: z.enum(['final_output', 'voice']).optional(),
	/** Backend-owned: the voice_sessions row a 'voice' message was transcribed from. */
	voice_session_id: z.string().uuid().optional(),
	/**
	 * Backend-owned: what a 'voice' message is when it is not a spoken transcript line. 'show' is
	 * a draft, object or link the agent put on screen (show_in_chat); 'receipt' and
	 * 'receipt_summary' record what a call did. A spoken line has no kind.
	 */
	kind: z.string().max(40).optional(),
	final_output: messageFinalOutputSchema.optional(),
	/** Backend-owned: an agent's AskUserQuestion, surfaced as chips in chat. */
	question: messageQuestionSchema.optional(),
	/** Client-supplied: which options the human picked for a `question`. */
	question_answer: messageQuestionAnswerSchema.optional(),
	/** Backend-owned: an agent's request to connect an integration, shown as a card. */
	integration_connect: messageIntegrationConnectSchema.optional(),
	/** Backend-owned: an agent's request for a credential, shown as a Keychain card. */
	keychain_request: messageKeychainRequestSchema.optional(),
	/** Backend-owned: an agent's request to use an existing credential, shown as a card. */
	keychain_access_request: messageKeychainAccessRequestSchema.optional(),
	/** Backend-owned: an agent's request for more access to a connected integration, shown as a card. */
	integration_access_request: messageIntegrationAccessRequestSchema.optional(),
	/** Backend-owned: an agent's request to add a tool (MCP) server, shown as a card. */
	mcp_server_request: messageMcpServerRequestSchema.optional(),
	/** Backend-owned: an agent asking the person to act on its computer, shown as a card. */
	computer_request: messageComputerRequestSchema.optional(),
	/** Backend-owned: an agent's card asking the person to pick an integration's owner and set access. */
	integration_owner_request: messageIntegrationOwnerRequestSchema.optional(),
	/** Agent-written: the steps the agent plans, shown as a plan card. Old apps show the text. */
	plan: messagePlanSchema
		.describe(
			'Steps you plan, shown as a plan card. Also write the steps in the message text. Set version to 1.',
		)
		.optional(),
	/** Agent-written: the sources and times behind the numbers in the message. Old apps ignore it. */
	sources: messageSourcesSchema
		.describe(
			'Where the numbers or lists in your message came from: one name and one as_of time per source. Set version to 1. Only name what you really read.',
		)
		.optional(),
	/** Agent-written: a before and after for one field, shown with Apply and Dismiss. */
	proposed_edit: messageProposedEditSchema
		.describe(
			'A change you propose to one field of one object, shown with Apply and Dismiss. Also describe it in the message text. Set version to 1.',
		)
		.optional(),
	/**
	 * Client-supplied: this message is the person's answer to a card (a message id), so the
	 * card reads as answered whenever the chat is opened again.
	 */
	card_answer: messageCardAnswerSchema.optional(),
	/**
	 * Client-supplied: the message this one quotes (a message id). Stored and returned as sent, so
	 * an app can jump to the exact original instead of matching on text and author. The id is
	 * only echoed, never looked up, so it cannot reach into another conversation.
	 */
	quoted_message_id: z.number().int().positive().optional(),
	/** Backend-owned: the helper session whose result this message hands to its sender. */
	helper_return: z.string().uuid().optional(),
	/**
	 * Client-supplied: the message is a nudge for the agent (a card's Done or Allow), not
	 * something the person wrote. The agent receives it as usual; the chat does not draw it.
	 */
	hidden_from_chat: z.literal(true).optional(),
	/** Backend-owned: how the server itself put this message in the chat. */
	delivery: messageDeliverySchema.optional(),
	/** Backend-owned: the intro's first-step buttons, written once with the intro. */
	suggested_steps: suggestedStepsSchema.optional(),
	/** Backend-owned: the providers the intro's job needs, in the creator's order. */
	needed_tools: neededToolsSchema.optional(),
	/** Backend-owned: how many trailing paragraphs of the intro body the web drops when it draws the buttons and rows. */
	plain_tail: z.number().int().min(0).max(10).optional(),
	/** Client-supplied: the intro step a message was sent from. */
	from_suggested_step: fromSuggestedStepSchema.optional(),
	/**
	 * Client-supplied: where the person started the chat from, a category only (no text). Set on
	 * the first message of a chat started from the iPhone share sheet. It carries no authority and
	 * only lets share-started chats be counted from saved messages.
	 */
	started_from: startedFromSchema.optional(),
	/** Backend-owned: the `commented` event this message was copied from (object chats). */
	comment_event_id: z.number().int().optional(),
})

/**
 * Strips the backend-owned markers from client-supplied metadata so the
 * `source` discriminator stays trustworthy — the frontend reconciles its
 * optimistic bubble against it, and a client could otherwise claim it.
 */
export function stripServerOwnedMetadata<T extends Record<string, unknown> | undefined>(
	metadata: T,
	options: { callerType?: string } = {},
): T {
	if (!metadata) return metadata
	// `plan`, `proposed_edit` and `sources` are written by agents through the post tool, so only a
	// person (or any non-agent caller) loses them.
	// Link previews are saved by the server after it reads a page: nobody, agents included, may send one.
	const { link_previews: _linkPreviews, ...unlinked } = metadata
	const { plan: _plan, proposed_edit: _proposedEdit, sources: _sources, ...kept } = unlinked
	const {
		source: _source,
		final_output: _finalOutput,
		question: _question,
		voice_session_id: _voiceSessionId,
		kind: _kind,
		integration_connect: _integrationConnect,
		helper_return: _helperReturn,
		delivery: _delivery,
		suggested_steps: _suggestedSteps,
		needed_tools: _neededTools,
		plain_tail: _plainTail,
		keychain_request: _keychainRequest,
		keychain_access_request: _keychainAccessRequest,
		integration_access_request: _integrationAccessRequest,
		mcp_server_request: _mcpServerRequest,
		computer_request: _computerRequest,
		integration_owner_request: _integrationOwnerRequest,
		comment_event_id: _commentEventId,
		card_resolved: _cardResolved,
		question_answered: _questionAnswered,
		relay: _relay,
		device_languages: _deviceLanguages,
		via: _via,
		...rest
	} = options.callerType === 'agent' ? unlinked : kept
	return rest as T
}

/** What a group chat is about: an object (task, bet, insight) or an installed loop. */
export const conversationSubjectSchema = z.object({
	type: z.enum(['object', 'loop']),
	id: z.string().uuid(),
})

/**
 * A message needs words or a file. Empty content is allowed only when the metadata carries
 * at least one attachment, so a message with neither is still refused.
 */
function hasAttachments(metadata: { attachments?: unknown[] } | undefined): boolean {
	return (metadata?.attachments?.length ?? 0) > 0
}

export const createConversationSchema = z
	.object({
		// With a subject, asking again returns the chat that already exists for it
		// (and adds any new participants) instead of creating a second one.
		subject: conversationSubjectSchema.optional(),
		title: z.string().min(1, 'Title cannot be empty').max(CONVERSATION_TITLE_MAX_LENGTH),
		participant_actor_ids: z.array(z.string().uuid()).max(MAX_CONVERSATION_PARTICIPANTS),
		// Open the direct message (DM) with the one other participant instead of a new
		// topical chat: the pair's existing DM is returned (200), or created once (201,
		// titled with `title`). Leave it out for a new topical chat, which is always created.
		direct: z.boolean().optional(),
		initial_message: z.string().max(MESSAGE_MAX_LENGTH).optional(),
		// Structured context (objects/notifications picked via the composer) for the
		// initial message — mirrors postMessageSchema's metadata so a brand-new
		// conversation's first turn renders context as chips instead of inline text.
		initial_message_metadata: messageMetadataSchema.optional(),
	})
	.refine(
		(v) =>
			v.initial_message === undefined ||
			v.initial_message.length > 0 ||
			hasAttachments(v.initial_message_metadata),
		{
			message: 'Message cannot be empty',
			path: ['initial_message'],
		},
	)

export const updateConversationSchema = z
	.object({
		title: z.string().min(1, 'Title cannot be empty').max(CONVERSATION_TITLE_MAX_LENGTH).optional(),
		// Labels for grouping chats, for example a team name. Replaces the whole list.
		tags: tagListSchema.optional(),
		// The message to pin at the top of the chat for everyone in it, or null to unpin. One at a
		// time: pinning another replaces the first. Must be a live message of this chat.
		pinned_message_id: z.number().int().positive().nullable().optional(),
	})
	.refine(
		(v) => v.title !== undefined || v.tags !== undefined || v.pinned_message_id !== undefined,
		{
			message: 'Send a title, tags, a pinned message, or any of them',
		},
	)

export const addConversationParticipantsSchema = z.object({
	actor_ids: z.array(z.string().uuid()).min(1).max(MAX_CONVERSATION_PARTICIPANTS),
})

/** `team=a,b` and `type=direct,topic`: comma-separated, blanks dropped, repeats removed. */
const commaList = (raw: unknown) =>
	typeof raw === 'string'
		? [
				...new Set(
					raw
						.split(',')
						.map((s) => s.trim())
						.filter(Boolean),
				),
			]
		: raw

export const conversationListQuerySchema = z.object({
	pinned: booleanQueryParam.optional(),
	// Excludes archived conversations by default — matches the mockup's
	// default "Chats" list, archived ones need an explicit filter to surface.
	archived: booleanQueryParam.default(false),
	unread_only: booleanQueryParam.optional(),
	subject_type: z.enum(['object', 'loop']).optional(),
	subject_id: z.string().uuid().optional(),
	// Only chats with a message after this time (ISO 8601).
	updated_after: z.string().datetime({ offset: true }).optional(),
	// Only chats that still have at least one human participant.
	has_human: booleanQueryParam.optional(),
	// 'pinned' (default) keeps pinned chats on top, as the chat list shows them;
	// 'activity' orders purely by last message, newest first.
	sort: z.enum(['pinned', 'activity']).default('pinned'),
	// 'priority' keeps only what the chat rail always lists in full: direct messages, pinned
	// chats and chats with unread messages. 'recent' is everything else. Omitted = both.
	scope: z.enum(['priority', 'recent']).optional(),
	// The default list's listing rules: leave out empty direct messages with agents, chats with
	// retired agents and topic chats quiet for about 14 days, unless pinned or unread. Nothing is
	// archived; the chats stay in search and return when a new message arrives.
	hide_quiet: booleanQueryParam.optional(),
	// A chat the person put on Later leaves the normal list until a new message arrives. true: only
	// the chats on Later (the Later filter). false or left out: everything else. Ignored for the
	// archived list and for a lookup by subject, which still find a chat that is on Later.
	later: booleanQueryParam.optional(),
	// true: only the chats that are one half of a support chat between a customer workspace and ours
	// (the External filter). Left out: no such narrowing.
	external: booleanQueryParam.optional(),
	// Only chats with at least one agent on one of these teams. A team is an agent's first tag
	// (A to Z, case ignored), the same rule as the Agents page. A chat's own tags do not count.
	team: z.preprocess(commaList, z.array(z.string().max(80)).max(50)).optional(),
	// Only chats of these types (OR): direct, topic or group. See chatType in the shared package.
	type: z.preprocess(commaList, z.array(z.enum(CHAT_TYPES)).max(CHAT_TYPES.length)).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(30),
	offset: z.coerce.number().int().min(0).default(0),
})

export const postMessageSchema = z
	.object({
		content: z
			.string()
			.max(MESSAGE_MAX_LENGTH, `Message must be ${MESSAGE_MAX_LENGTH} characters or fewer.`),
		metadata: messageMetadataSchema.optional(),
		// Only honored when the caller is an agent actor and the referenced
		// session belongs to them + carries this conversation in
		// config.conversation — see conversations route for the ownership check.
		// Ignored (silently) otherwise, e.g. for human-authored messages.
		session_id: z.string().uuid().optional(),
		// Post as a reply in the thread rooted at this message. The root must be a
		// top-level message of the same conversation (threads do not nest).
		thread_root_id: z.number().int().positive().optional(),
		// With thread_root_id: also show the reply in the main timeline.
		also_in_channel: z.boolean().optional(),
		// An agent posting mid-turn continues the thread the turn's message was written in when
		// no thread_root_id is given; a turn started by a top-level message posts to the main
		// timeline, since people start threads and agents do not. true opts out of the thread.
		// Ignored when thread_root_id is given, and for anyone but an agent in its own session
		// for this chat.
		top_level: z.boolean().optional(),
	})
	.refine((v) => v.content.length > 0 || hasAttachments(v.metadata), {
		message: 'Message cannot be empty',
		path: ['content'],
	})

export const editMessageSchema = z.object({
	content: z
		.string()
		.min(1, 'Message cannot be empty')
		.max(MESSAGE_MAX_LENGTH, `Message must be ${MESSAGE_MAX_LENGTH} characters or fewer.`),
	// The tagged ids after the edit. Omitted: the stored ids stay as they are. Sent: they replace
	// the stored ids, and only ids that were not stored before wake anyone.
	metadata: z.object({ mentions: messageMetadataSchema.shape.mentions }).optional(),
})

export const messageQuerySchema = z.object({
	before_id: z.coerce.number().int().positive().optional(),
	after_id: z.coerce.number().int().positive().optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	// Return only the replies of this thread (newest-first like the main list).
	thread_root_id: z.coerce.number().int().positive().optional(),
})

export const threadListQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(30),
	// Every thread of this chat, including threads the caller neither started nor replied in ("Threads
	// for this chat"). Must be a chat the caller is in. Without it only the caller's own threads.
	conversation_id: z.string().uuid().optional(),
})

export const markThreadReadSchema = z.object({
	last_read_message_id: z.number().int().positive(),
})

export const updateConversationParticipantStateSchema = z
	.object({
		pinned: z.boolean().optional(),
		archived: z.boolean().optional(),
		// Advance-only read cursor. The route wraps this in GREATEST() so read
		// state never regresses; a *reset* is `mark_unread` below, not a lower id.
		last_read_message_id: z.number().int().positive().optional(),
		/**
		 * Reset the caller's read cursor to "nothing read yet". Writes null
		 * directly rather than a sentinel id, because null is already the one
		 * value the read queries COALESCE to 0 and a fresh participant row starts
		 * at — so 0 never has to travel on the wire, and last_read_message_id
		 * stays positive-only.
		 */
		mark_unread: z.boolean().optional(),
		/**
		 * Put the chat on Later (true) or take it back (false), for the caller only. Later also ends by
		 * itself when a new message arrives in the chat.
		 */
		later: z.boolean().optional(),
		/**
		 * Mute the chat (true) or take the mute back (false), for the caller only. Nobody else sees
		 * it, and only the caller ends it.
		 */
		muted: z.boolean().optional(),
	})
	.refine(
		(v) =>
			v.pinned !== undefined ||
			v.archived !== undefined ||
			v.last_read_message_id !== undefined ||
			v.mark_unread !== undefined ||
			v.later !== undefined ||
			v.muted !== undefined,
		{
			message:
				'At least one of pinned, archived, last_read_message_id, mark_unread, later, or muted must be provided',
		},
	)
	.refine((v) => !(v.mark_unread === true && v.last_read_message_id !== undefined), {
		message: 'mark_unread and last_read_message_id cannot be provided together',
	})

export type MessageMetadata = z.infer<typeof messageMetadataSchema>
export type MessagePlan = z.infer<typeof messagePlanSchema>
export type MessageProposedEdit = z.infer<typeof messageProposedEditSchema>
export type MessageDelivery = z.infer<typeof messageDeliverySchema>
export type SuggestedStep = z.infer<typeof suggestedStepSchema>
export type NeededTool = z.infer<typeof neededToolSchema>
export type FromSuggestedStep = z.infer<typeof fromSuggestedStepSchema>
export type MessageFinalOutput = z.infer<typeof messageFinalOutputSchema>
export type MessageQuestion = z.infer<typeof messageQuestionSchema>
export type MessageIntegrationConnect = z.infer<typeof messageIntegrationConnectSchema>
export type MessageQuestionItem = z.infer<typeof messageQuestionItemSchema>
export type MessageQuestionAnswer = z.infer<typeof messageQuestionAnswerSchema>

/**
 * The plain-markdown rendering of a question set, used as the message's
 * `content`. Everything that isn't the chip-aware chat UI reads this.
 */
export function formatQuestionsAsMarkdown(questions: MessageQuestionItem[]): string {
	return questions
		.map((q) => {
			const options = q.options.map(
				(o) => `- **${o.label}**${o.description ? ` — ${o.description}` : ''}`,
			)
			return [q.question, ...options].join('\n')
		})
		.join('\n\n')
}

/** The `connect-card` request body: the provider `connect_integration` was called with. */
export const sessionConnectCardSchema = z.object({
	provider: z.string().min(1).max(100),
})

/**
 * The plain-markdown rendering of a connect card, used as the message's
 * `content` so every reader that isn't the chat UI still says what is needed.
 */
export function formatIntegrationConnectAsMarkdown(displayName: string): string {
	return `Connect **${displayName}** to continue — use the Connect card below, or go to Settings → Integrations.`
}

/** The `keychain-card` request body: the tool input, minus the session the server knows. */
export const sessionKeychainCardSchema = z.object({
	kind: z.enum(KEYCHAIN_REQUEST_KINDS),
	suggested_name: z.string().trim().min(1).max(80).optional(),
	hint: z.string().trim().min(1).max(300).optional(),
	/** Agents that will use it. Ids that are not agents in this workspace are ignored. */
	target_agent_ids: z.array(z.string().max(64)).max(10).optional(),
})

/**
 * The plain-markdown rendering of a keychain card, used as the message's `content` so
 * every reader that isn't the chat UI still says what is needed.
 */
export function formatKeychainRequestAsMarkdown(
	kind: KeychainRequestKind,
	suggestedName?: string,
	hint?: string,
): string {
	const what = kind === 'login' ? 'a login (username and password)' : 'an API key'
	const named = suggestedName ? ` for **${suggestedName}**` : ''
	const why = hint ? ` ${hint}` : ''
	return `I need ${what}${named}.${why} Add it with the Keychain card below, or in Settings → Keychain. It goes straight to your vault, so I never see it.`
}

/** The `keychain-access-card` request body: the tool input, minus the session the server knows. */
export const sessionKeychainAccessCardSchema = z.object({
	/** The credential's name, as listed by `list_keychain_credentials`. */
	credential_name: z.string().trim().min(1).max(80),
	hint: z.string().trim().min(1).max(300).optional(),
})

/** The plain-markdown rendering of an access card, for every reader that isn't the chat UI. */
export function formatKeychainAccessRequestAsMarkdown(
	credentialName: string,
	hint?: string,
): string {
	const why = hint ? ` ${hint}` : ''
	return `I'd like to use **${credentialName}** from your Keychain.${why} Allow it with the card below, or in Settings → Keychain. I never see the secret itself.`
}

/** The `integration-access-card` request body: the tool input, minus the session the server knows. */
export const sessionIntegrationAccessCardSchema = z.object({
	integration_id: z.string().uuid(),
	level: z.enum(INTEGRATION_ACCESS_REQUEST_LEVELS),
	/** Action group key to the level needed in it. Only on an integration with action groups. */
	groups: z.record(z.string().max(60), z.enum(INTEGRATION_ACCESS_REQUEST_LEVELS)).optional(),
	reason: z.string().trim().min(1).max(300).optional(),
})

/** The plain-markdown rendering of an integration access card, for every reader that isn't the chat UI. */
export function formatIntegrationAccessRequestAsMarkdown(
	displayName: string,
	level: IntegrationAccessRequestLevel,
	reason?: string,
	groups: { label: string; level: IntegrationAccessRequestLevel }[] = [],
): string {
	const name = (l: IntegrationAccessRequestLevel) =>
		l === 'read_write' ? 'Full access' : l === 'draft' ? 'Draft access' : 'Read access'
	const why = reason ? ` ${reason}` : ''
	const perGroup =
		groups.length > 0
			? `, and ${groups.map((g) => `${name(g.level)} for ${g.label.toLowerCase()}`).join(', ')}`
			: ''
	return `I'd like ${name(level)} to **${displayName}**${perGroup}.${why} Allow it with the card below, or in Settings → Integrations.`
}

/** The `mcp-server-card` request body: the tool input, minus the session the server knows. */
export const sessionMcpServerCardSchema = z.object({
	name: z.string().trim().min(1).max(60),
	hint: z.string().trim().min(1).max(300).optional(),
	type: z.enum(['stdio', 'http']).optional(),
	command: z.string().trim().min(1).max(512).optional(),
	args: z.array(z.string().max(2048)).max(100).optional(),
	url: z.string().trim().min(1).max(2048).optional(),
	env: z.record(z.string().max(100), z.string().max(4096)).optional(),
	headers: z.record(z.string().max(100), z.string().max(4096)).optional(),
	secret_env: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
	secret_headers: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
})

/** The plain-markdown rendering of an add-server card, for every reader that isn't the chat UI. */
export function formatMcpServerRequestAsMarkdown(name: string, hint?: string): string {
	const why = hint ? ` ${hint}` : ''
	return `I'd like to add the **${name}** tool server.${why} Add it with the card below, or in Settings → Integrations. Any key it needs goes straight into the server, so I never see it.`
}

/** The `computer-card` request body: the tool input, minus the session the server knows. */
export const sessionComputerCardSchema = z.object({
	/** What the person should do, e.g. "Log in to e-conomic and approve the 2FA prompt." */
	task: z.string().trim().min(1).max(500),
})

/** The plain-markdown rendering of a computer card, for every reader that isn't the chat UI. */
export function formatComputerRequestAsMarkdown(task: string): string {
	return `I need you to do something on my computer: ${task}\n\nOpen it with the card below. Press Done there when you have finished, and I will carry on.`
}

/** The `integration-owner-card` request body: the tool input, minus the session the server knows. */
export const sessionIntegrationOwnerCardSchema = z.object({
	/** The connected integration, from list_integrations. */
	integration_id: z.string().uuid(),
})

/** The plain-markdown rendering of an owner card, for every reader that isn't the chat UI. */
export function formatIntegrationOwnerRequestAsMarkdown(name: string): string {
	return `${name} is connected. Pick the one agent that owns it and set what each agent may do with it, with the card below or in Settings → Integrations.`
}

/** The `ask` request body: the tool input, as the in-container hook forwards it. */
export const sessionAskSchema = z.object({
	questions: z.array(messageQuestionItemSchema).min(1).max(MESSAGE_MAX_QUESTIONS),
})

export const MESSAGE_REACTION_MAX_LENGTH = 16

/** One emoji (possibly several code points: skin tones, ZWJ sequences, variation selectors). */
export const reactionEmojiSchema = z
	.string()
	.min(1)
	.max(MESSAGE_REACTION_MAX_LENGTH)
	.refine((v) => /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u.test(v), {
		message: 'Must be an emoji',
	})

export const addReactionSchema = z.object({ emoji: reactionEmojiSchema })

export const removeReactionQuerySchema = z.object({ emoji: reactionEmojiSchema })
