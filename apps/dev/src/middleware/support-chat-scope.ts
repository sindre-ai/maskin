import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { createApiError } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { resolveCallerChat } from '../lib/integrations/chat-lift'

/**
 * Support chats are the External chats on our side, where customer text is copied in. Customer
 * Success sits in every one of them and its replies reach the customer with no person reading
 * them first, so a customer could try to talk it into reading another customer's chat.
 *
 * The prompt rule asks it not to. This is the guard that does not depend on it asking nicely:
 * a session that was started from a support chat can read only that chat and its own sessions.
 * Everything else that would show text from another chat is refused, whatever the agent was told.
 *
 * Limit, said plainly: this is a tool-level guard, not a sandbox, the same as the pilot hold. It
 * reads the X-Maskin-Session-Id header the session's own tool entries carry. An agent that drops
 * the header, or calls the API from the container shell with its own key, is not stopped here.
 *
 * Mount after the auth middleware and the session-id middleware, and before any read cache.
 */

export type IsSupportChat = (
	db: Database,
	input: { workspaceId: string; conversationId: string },
) => Promise<boolean>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const GUARDED_ROUTES =
	/^\/api\/(conversations|sessions|search|notifications|events|for-you)(\/|$)/

export const SUPPORT_SCOPE_MESSAGE =
	'In a support chat you can read only this chat. Answer from what the customer wrote here.'

type Verdict = 'allow' | 'deny' | 'check_session'

/**
 * What a scoped session may do with one path. Pure: the route table is the whole rule.
 * - /api/conversations/{id}...: only its own chat. Lists and threads are refused.
 * - /api/sessions/{id}...: its own session, or a session of its own chat (checked by the caller).
 *   Lists are refused unless they ask for its own chat. Usage, stats and active are refused.
 * - /api/search: refused. It searches chat text across the workspace.
 * - /api/notifications, /api/events and /api/for-you, reads only: refused. A notification holds a
 *   preview of a chat message (an agent's question, for one), the event feed names chats and their
 *   titles, and a For You card carries comment text and the object body behind it, for any member
 *   an agent names. Posting a comment (POST /api/events), resolving a notification and dismissing
 *   a For You card stay open, they reveal nothing.
 */
export function judgePath(
	path: string,
	query: { conversation_id?: string | undefined },
	scope: { conversationId: string; sessionId: string },
	method = 'GET',
): { verdict: Verdict; sessionId?: string } {
	const parts = path.replace(/\/+$/, '').split('/').filter(Boolean)
	if (parts[0] !== 'api') return { verdict: 'allow' }

	if (parts[1] === 'notifications' || parts[1] === 'events' || parts[1] === 'for-you') {
		return { verdict: method === 'GET' || method === 'HEAD' ? 'deny' : 'allow' }
	}

	if (parts[1] === 'search') return { verdict: 'deny' }

	if (parts[1] === 'conversations') {
		const id = parts[2]
		if (!id) return { verdict: 'deny' }
		// "threads" and any other word that is not an id is a list across chats.
		if (!UUID.test(id)) return { verdict: 'deny' }
		return { verdict: id.toLowerCase() === scope.conversationId.toLowerCase() ? 'allow' : 'deny' }
	}

	if (parts[1] === 'sessions') {
		const id = parts[2]
		if (!id) {
			return {
				verdict:
					query.conversation_id?.toLowerCase() === scope.conversationId.toLowerCase()
						? 'allow'
						: 'deny',
			}
		}
		if (!UUID.test(id)) return { verdict: 'deny' }
		if (id.toLowerCase() === scope.sessionId.toLowerCase()) return { verdict: 'allow' }
		return { verdict: 'check_session', sessionId: id }
	}

	return { verdict: 'allow' }
}

export function supportChatScope(db: Database, isSupportChat: IsSupportChat) {
	return createMiddleware<{ Variables: { actorId?: string; actorType?: string } }>(
		async (c, next) => {
			const header = c.req.header('x-maskin-session-id')
			const workspaceId = c.req.header('x-workspace-id')
			const actorId = c.get('actorId')
			if (!header || !workspaceId || !actorId || c.get('actorType') !== 'agent') return next()
			// Most calls are not about chats. Skip the lookups for them.
			if (!GUARDED_ROUTES.test(c.req.path)) return next()

			const chat = await resolveCallerChat(db, header, { workspaceId, actorId })
			if (!chat) return next()
			if (!(await isSupportChat(db, { workspaceId, conversationId: chat.conversationId }))) {
				return next()
			}

			const { verdict, sessionId } = judgePath(
				c.req.path,
				{ conversation_id: c.req.query('conversation_id') },
				{ conversationId: chat.conversationId, sessionId: chat.sessionId },
				c.req.method,
			)
			if (verdict === 'allow') return next()

			if (verdict === 'check_session' && sessionId) {
				const [row] = await db
					.select({ conversationId: sessions.conversationId })
					.from(sessions)
					.where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, workspaceId)))
					.limit(1)
				if (row?.conversationId === chat.conversationId) return next()
			}

			return c.json(createApiError('NOT_FOUND', SUPPORT_SCOPE_MESSAGE), 404)
		},
	)
}
