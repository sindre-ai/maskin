import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	messages,
	workspaces,
} from '@maskin/db/schema'
import { CONVERSATION_TITLE_MAX_LENGTH, deriveConversationTitle } from '@maskin/shared'
import { and, asc, count, eq } from 'drizzle-orm'
import { isEuOnlyLlm } from '../lib/eu-only-llm'
import { recordEvent } from '../lib/events/record-event'
import {
	type ChatCredentials,
	buildProviderPrefs,
	readFallbackConfig,
	resolveChatCredentials,
} from '../lib/llm-routing'
import type { LLMTool } from '../lib/llm/adapter'
import { createLLMAdapter } from '../lib/llm/index'
import { logger } from '../lib/logger'
import type { WorkspaceSettings } from '../lib/types'
import { formatConversationTranscript } from './conversation-responder'

/**
 * Conversations are created with a generic placeholder ("New chat") and get a
 * real, content-derived title from this service instead — a cheap same-process
 * LLM call on the fallback route, never a container agent session.
 *
 * Two passes: an immediate one off the very first message (so the sidebar is
 * scannable within a second of starting a chat), and one refinement once the
 * thread has enough turns to know what it's actually about. A human rename
 * (PATCH /conversations/:id sets title_auto_state = 'manual') permanently ends
 * both.
 */

/** Refine the initial title once the thread reaches this many messages. */
const REFINE_AT_MESSAGES = 5
/** Messages fed to the refinement pass. */
const REFINE_CONTEXT_MESSAGES = 10
/**
 * The adapters (lib/llm/anthropic.ts, openai.ts) have no timeout, retry, or
 * abort support, so the deadline has to live at the call site. A title is
 * cosmetic — a hung provider must not leave the state column claimed forever.
 */
const TITLE_CALL_TIMEOUT_MS = 15_000
/**
 * Well under CONVERSATION_TITLE_MAX_LENGTH (200), the storage limit. The cut is
 * stored, so the header can never show more than this; keep it roomy enough for
 * the wide thread header and let the narrow sidebar row truncate in CSS.
 */
const TITLE_MAX_CHARS = 80

type TitleAutoState = 'none' | 'initial' | 'refined' | 'manual'

/**
 * The frontend's own no-content fallback (new-chat-form.tsx / chats/new.tsx),
 * and what a pre-auto-titler row was created with. The deterministic fallback
 * below only replaces *this* — a conversation created with a real, caller-
 * supplied title (an API/MCP integration, a test fixture) keeps it when the
 * LLM path can't produce a title, instead of being silently overwritten by a
 * derivation of a message the caller never asked to have titled.
 */
const PLACEHOLDER_TITLE = 'New chat'

/**
 * Titling's own route onto the operator's OpenRouter account, the same one
 * dictation (services/transcription.ts) bills to. A title is one tiny call on
 * the small model, so it is not gated on the workspace's plan: enterprise and
 * bring-your-own-model workspaces have no chat-usable key (Claude sign-in does
 * not count) and would otherwise never get one. Deliberately separate from
 * resolveChatCredentials, whose entitlement gate (#1487) still decides what the
 * responder may spend. Returns null when the operator key isn't configured.
 */
function resolveOperatorTitleCredentials(): ChatCredentials | null {
	const fallback = readFallbackConfig()
	if (!fallback.apiKey) return null
	const providerPrefs = buildProviderPrefs(fallback)
	return {
		provider: 'openai',
		apiKey: fallback.apiKey,
		// OpenAI-style path, as in resolveChatCredentials (fallback.baseUrl
		// targets the Claude CLI and has no /v1).
		baseUrl: 'https://openrouter.ai/api/v1',
		model: fallback.smallModel ?? fallback.model ?? 'deepseek/deepseek-v4.1-flash',
		...(providerPrefs && { providerPrefs }),
	}
}

const SET_TITLE_TOOL: LLMTool = {
	name: 'set_conversation_title',
	description: 'Set a short, descriptive title for this conversation.',
	parameters: {
		type: 'object',
		properties: {
			title: {
				type: 'string',
				description:
					'A 3-6 word title describing what this conversation is about. No quotes, no trailing punctuation.',
			},
		},
		required: ['title'],
	},
}

const SYSTEM_PROMPT = [
	'You write short titles for chat conversations, like the ones in a chat app sidebar.',
	'Rules: 3-6 words. Describe the topic or task, never the participants ("Deploy pipeline failing", not "Chat with Code Reviewer").',
	'No quotes, no trailing punctuation, no "Conversation about" preamble. Capitalise the first word only, unless a proper noun follows.',
	'Call set_conversation_title with your answer.',
].join(' ')

/**
 * Decides whether this conversation is due for an (initial or refined) title
 * and, if so, generates one. Fire-and-forget from the message-post path —
 * never throws, and every failure mode leaves the existing title untouched.
 */
export async function maybeGenerateConversationTitle(ctx: {
	db: Database
	workspaceId: string
	conversationId: string
}): Promise<void> {
	const { db, workspaceId, conversationId } = ctx

	const [conversation] = await db
		.select({
			id: conversations.id,
			createdBy: conversations.createdBy,
			titleAutoState: conversations.titleAutoState,
			title: conversations.title,
		})
		.from(conversations)
		.where(and(eq(conversations.id, conversationId), eq(conversations.workspaceId, workspaceId)))
		.limit(1)
	if (!conversation) return

	const state = conversation.titleAutoState as TitleAutoState
	if (state === 'refined' || state === 'manual') return

	const [countRow] = await db
		.select({ value: count() })
		.from(messages)
		.where(eq(messages.conversationId, conversationId))
	const messageCount = countRow?.value ?? 0

	let target: TitleAutoState
	let contextLimit: number
	if (state === 'none' && messageCount >= 1) {
		target = 'initial'
		contextLimit = 1
	} else if (state === 'initial' && messageCount >= REFINE_AT_MESSAGES) {
		target = 'refined'
		contextLimit = REFINE_CONTEXT_MESSAGES
	} else {
		return
	}

	// Claim the transition BEFORE calling the LLM. Every message post fires this
	// function, so without the claim a burst of messages would each see the same
	// pre-state and all call the provider. The conditional WHERE makes the claim
	// atomic: exactly one caller gets rows back, the rest return here.
	const claimed = await db
		.update(conversations)
		.set({ titleAutoState: target })
		.where(and(eq(conversations.id, conversationId), eq(conversations.titleAutoState, state)))
		.returning({ id: conversations.id })
	if (claimed.length === 0) return

	// Set once the title write has committed. Past that point the claim must NOT
	// be handed back: doing so would leave the conversation holding a real title
	// with an eligible state, so the next message would re-run the pass and
	// overwrite what was just written (with a second provider call).
	let committed = false

	// Any failure before that must hand the claim back, or the conversation is
	// stuck on its placeholder forever. Guarded on the target state so a manual
	// rename that lands mid-call isn't clobbered back to an auto state.
	const releaseClaim = async () => {
		try {
			await db
				.update(conversations)
				.set({ titleAutoState: state })
				.where(and(eq(conversations.id, conversationId), eq(conversations.titleAutoState, target)))
		} catch (err: unknown) {
			logger.error('Failed to release conversation title claim', {
				conversationId,
				error: String(err),
			})
		}
	}

	// Writes the resolved title guarded on the claim we still hold and, on
	// success, emits the `conversation_updated` event that drives SSE refresh
	// of the list + header (sse-invalidation.ts). Returns whether the DB row
	// was actually updated (a manual rename racing the LLM call flips the
	// state to `manual`, and the guarded WHERE correctly does nothing in that
	// case — so releasing the claim below would be wrong).
	const commitTitle = async (title: string, source: 'llm' | 'derived'): Promise<boolean> => {
		const updated = await db
			.update(conversations)
			.set({ title, updatedAt: new Date() })
			.where(and(eq(conversations.id, conversationId), eq(conversations.titleAutoState, target)))
			.returning({ id: conversations.id })
		if (updated.length === 0) return false
		committed = true

		// Same action as the manual rename in routes/conversations.ts, with
		// `auto` in the payload to distinguish them in the audit log. This is also what drives
		// the live UI update: sse-invalidation.ts refreshes the conversation list
		// and detail on any entity_type 'conversation' event. actorId is the
		// conversation's creator — a background job has no acting actor (same
		// convention as TokenManager.markRevoked).
		await recordEvent(db, {
			workspaceId,
			actorId: conversation.createdBy,
			action: 'conversation_updated',
			entityType: 'conversation',
			entityId: conversationId,
			data: { title, auto: true, pass: target, source },
		})
		return true
	}

	// Deterministic first-message-derived title, matching what the frontend
	// composer produces via `deriveConversationTitle` from @maskin/shared.
	// Used as the initial-pass fallback whenever the LLM path cannot produce a
	// title (no chat-callable credentials, an LLM error, a model that emits
	// no tool call): a conversation whose only observed title has been "New
	// chat" — because the frontend passed that as its own no-content fallback,
	// or because the row predates the auto-titler — still lands on a real,
	// content-derived title on its next message, without waiting for an LLM
	// route to come online. On refinement we don't rederive: the initial pass
	// already wrote a content-derived title from the same message, so
	// re-running the same derivation would just replace it with itself and
	// noise the audit log. If the refinement LLM call fails the initial title
	// stays as it is.
	const applyDeterministicFallback = async (): Promise<boolean> => {
		if (target !== 'initial') return false
		const currentTitle = conversation.title?.trim()
		if (currentTitle && currentTitle !== PLACEHOLDER_TITLE) {
			// A chat started with the agent's name as its title ("Developer") has
			// no title of its own yet, so it counts as a placeholder too.
			const [named] = await db
				.select({ id: actors.id })
				.from(conversationParticipants)
				.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
				.where(
					and(
						eq(conversationParticipants.conversationId, conversationId),
						eq(actors.name, currentTitle),
					),
				)
				.limit(1)
			if (!named) return false
		}
		const [firstMessage] = await db
			.select({ content: messages.content })
			.from(messages)
			.where(eq(messages.conversationId, conversationId))
			.orderBy(asc(messages.id))
			.limit(1)
		const content = firstMessage?.content?.trim()
		if (!content) return false
		// The second arg is only returned when `content` is empty, which the
		// trim + guard above already excludes — so it never surfaces.
		const derived = deriveConversationTitle(content, '')
		if (!derived) return false
		return await commitTitle(derived, 'derived')
	}

	try {
		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1)
		const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}

		// No agent config: the workspace's own key if it has a usable one, else
		// the operator's small model (see resolveOperatorTitleCredentials).
		// Titling isn't attributable to any one agent. The operator route is also
		// the second try when the workspace's own route fails: a saved endpoint
		// that is merely mis-typed (an OpenRouter base URL without /v1) is still a
		// credential, so it would otherwise shadow the operator key forever.
		const workspaceCredentials = resolveChatCredentials({
			workspaceId,
			wsSettings,
			// Absent row => treat as entitled, i.e. refuse the Maskin key.
			// Titling degrades to a placeholder title, which is the safe
			// direction when we can't read the workspace.
			workspace: {
				enterpriseGranted: ws ? ws.enterpriseGranted : true,
				billingOwnerId: ws?.billingOwnerId ?? null,
			},
			agent: { provider: null, apiKey: null, model: null },
		})
		// EU-only: the operator route is Maskin's own OpenRouter account, which is not an EU-only
		// route, so a title is then written without a model call (the fallback below).
		const operatorCredentials = isEuOnlyLlm(wsSettings) ? null : resolveOperatorTitleCredentials()
		const routes: { route: 'workspace' | 'operator'; credentials: ChatCredentials }[] = []
		if (workspaceCredentials) routes.push({ route: 'workspace', credentials: workspaceCredentials })
		// The workspace already resolved to the operator key (Maskin-funded plan):
		// a second identical call would only repeat the failure.
		if (operatorCredentials && operatorCredentials.apiKey !== workspaceCredentials?.apiKey) {
			routes.push({ route: 'operator', credentials: operatorCredentials })
		}
		if (routes.length === 0) {
			// No LLM route the same-process call can use (the operator key isn't
			// configured either). Warn so an operator can tell
			// titling took the LLM-less path, then still write a content-derived
			// title on the initial pass so the conversation never sits on the
			// placeholder the frontend passed as a fallback.
			logger.warn('Conversation auto-title skipped — no chat-callable credentials', {
				workspaceId,
				conversationId,
			})
			if (!(await applyDeterministicFallback())) await releaseClaim()
			return
		}

		const historyRows = await db
			.select({ actorName: actors.name, content: messages.content })
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
			.where(eq(messages.conversationId, conversationId))
			.orderBy(asc(messages.id))
			.limit(contextLimit)
		if (historyRows.length === 0) {
			await releaseClaim()
			return
		}

		let title: string | null = null
		let lastError: unknown
		for (const { route, credentials } of routes) {
			try {
				title = await requestTitle(credentials, historyRows)
			} catch (err) {
				// Network error, non-2xx, malformed response, or the timeout: infra,
				// not the model's answer. Try the next route before giving up.
				lastError = err
				logger.warn('Conversation auto-title route failed', {
					conversationId,
					route,
					model: credentials.model,
					error: String(err),
				})
				continue
			}
			if (title) {
				logger.info('Conversation auto-title generated', {
					conversationId,
					source: 'llm',
					route,
					model: credentials.model,
					pass: target,
				})
				break
			}
			logger.warn('Conversation auto-title produced no usable title', {
				conversationId,
				route,
				model: credentials.model,
			})
		}

		if (!title) {
			// No route produced a title. The old behaviour released the claim and
			// waited for the next message to try the same model again — reliably
			// empty for a workspace routed at a model that never answers, which is how
			// a conversation sits on its placeholder for its whole life. Fall back to
			// the deterministic first-message derivation so at least the initial pass
			// always yields a content-based title.
			if (lastError !== undefined) {
				logger.error('Conversation auto-title failed', {
					conversationId,
					workspaceId,
					titleCommitted: false,
					error: String(lastError),
				})
			}
			if (!(await applyDeterministicFallback())) await releaseClaim()
			return
		}

		// Guarded on the state we claimed: if a human renamed the conversation
		// while the LLM call was in flight, title_auto_state is now 'manual' and
		// this write correctly does nothing.
		if (!(await commitTitle(title, 'llm'))) return
	} catch (err) {
		// Network error, non-2xx, malformed response, or the timeout above — all
		// infra, since the model's own output arrives via tool_calls and is
		// handled there. Same as the "no usable title" branch above, we fall
		// back to the deterministic derivation on the initial pass before
		// releasing the claim, so an outage doesn't leave a conversation
		// permanently on its placeholder.
		//
		// Unless the title already landed: a throw after that point (the events
		// insert is the only candidate) means the audit row is missing and the
		// SSE refresh never fired, but the title itself is correct and final.
		// Releasing would turn that into a visible re-title on the next message.
		logger.error('Conversation auto-title failed', {
			conversationId,
			workspaceId,
			titleCommitted: committed,
			error: String(err),
		})
		if (committed) return
		try {
			if (await applyDeterministicFallback()) return
		} catch (fallbackErr) {
			logger.error('Conversation auto-title deterministic fallback failed', {
				conversationId,
				workspaceId,
				error: String(fallbackErr),
			})
		}
		await releaseClaim()
	}
}

/** One titling call on one route. Throws on any provider or network failure. */
async function requestTitle(
	credentials: ChatCredentials,
	historyRows: { actorName: string; content: string }[],
): Promise<string | null> {
	const adapter = createLLMAdapter(credentials.provider, {
		api_key: credentials.apiKey,
		base_url: credentials.baseUrl,
		extra_body: credentials.providerPrefs && { provider: credentials.providerPrefs },
	})
	const response = await withTimeout(
		adapter.chat({
			model: credentials.model,
			temperature: 0,
			tools: [SET_TITLE_TOOL],
			messages: [
				{ role: 'system', content: SYSTEM_PROMPT },
				{ role: 'user', content: `Conversation:\n${formatConversationTranscript(historyRows)}` },
			],
		}),
		TITLE_CALL_TIMEOUT_MS,
	)
	const call = response.tool_calls.find((tc) => tc.name === 'set_conversation_title')
	return sanitizeTitle(call?.arguments.title)
}

/**
 * Models like to answer with a quoted string or a `Title: ...` preamble even
 * when told not to. Strip that, then bound the length. Returns null when
 * nothing usable is left.
 */
export function sanitizeTitle(raw: unknown): string | null {
	if (typeof raw !== 'string') return null
	let title = raw.trim().replace(/\s+/g, ' ')
	title = title.replace(/^title:\s*/i, '')
	// Wrapping quotes, straight or curly.
	title = title.replace(/^["'“‘]+/, '').replace(/["'”’]+$/, '')
	title = title
		.trim()
		.replace(/[.,;:]+$/, '')
		.trim()
	if (!title) return null
	const limit = Math.min(TITLE_MAX_CHARS, CONVERSATION_TITLE_MAX_LENGTH)
	if (title.length > limit) title = `${title.slice(0, limit - 1).trimEnd()}…`
	return title
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`LLM call timed out after ${ms}ms`)), ms)
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(err: unknown) => {
				clearTimeout(timer)
				reject(err)
			},
		)
	})
}
