import type { Context, MiddlewareHandler } from 'hono'
import { routePath } from 'hono/route'
import { logger } from './logger'
import { parseClientBuild, parseClientVersion, resolveClientSourceLabel } from './request-timing'

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

// The routes a chat send goes through: the file upload calls (one request, two-step, or in parts)
// and the message write, its retry, and the call that starts a chat.
const UPLOAD_ROUTE = new RegExp(
	`^/api/files(?:/upload|/uploads(?:/(?<partsId>${UUID})(?:/complete)?)?|/(?<fileId>${UUID})/upload)?$`,
	'i',
)
const MESSAGE_ROUTE = new RegExp(
	`^/api/conversations(?:/(?<chatId>${UUID})/messages(?:/(?<messageId>${UUID})/retry)?)?$`,
	'i',
)

export interface ChatWriteTarget {
	kind: 'upload' | 'message'
	conversationId?: string
	fileId?: string
	messageId?: string
}

/** Which chat-send write a request is, with the ids in its path, or null for any other request. */
export function chatWriteTarget(method: string, path: string): ChatWriteTarget | null {
	if (method === 'POST' || method === 'PUT') {
		const upload = UPLOAD_ROUTE.exec(path)
		if (upload) {
			return { kind: 'upload', fileId: upload.groups?.fileId ?? upload.groups?.partsId }
		}
	}
	if (method === 'POST') {
		const message = MESSAGE_ROUTE.exec(path)
		if (message) {
			return {
				kind: 'message',
				conversationId: message.groups?.chatId,
				messageId: message.groups?.messageId,
			}
		}
	}
	return null
}

const UUID_ONLY = new RegExp(`^${UUID}$`, 'i')

/**
 * The chat id in the JSON body of a plain file create (POST /api/files), the one upload call that
 * carries it there instead of in the path. Hono keeps the parsed body, so this does not read the
 * request twice. Anything that is not a UUID, or a body that cannot be read, gives null.
 */
async function bodyConversationId(c: Context): Promise<string | null> {
	try {
		const body: unknown = await c.req.json()
		const id = (body as { conversation_id?: unknown } | null)?.conversation_id
		return typeof id === 'string' && UUID_ONLY.test(id) ? id : null
	} catch {
		return null
	}
}

/**
 * One `chat_write_request` line for each file upload and chat message write, so a failed send can
 * be counted afterwards: who sent it (actor id and type), from which client (`ui`, `ios`, `mcp`,
 * `other`, `none`, plus the iOS build and release), for which chat, and how it ended. Ids, sizes
 * and timing only: never a file name, message text, query string or the raw client header. Mount
 * it after auth, so the actor is known.
 */
export function chatWriteLog(): MiddlewareHandler {
	return async (c, next) => {
		const target = chatWriteTarget(c.req.method, c.req.path)
		if (!target) return next()

		const start = performance.now()
		try {
			await next()
		} finally {
			// A plain file create names its chat in the body; every other call has it in the path.
			const conversationId =
				target.conversationId ??
				(c.req.method === 'POST' && c.req.path === '/api/files'
					? await bodyConversationId(c)
					: null)
			const length = Number.parseInt(c.req.header('content-length') ?? '', 10)
			logger.info('chat_write_request', {
				kind: target.kind,
				method: c.req.method,
				route: routePath(c) || 'unmatched',
				status: c.res.status,
				duration_ms: Math.round(performance.now() - start),
				actor_id: c.get('actorId') ?? null,
				actor_type: c.get('actorType') ?? null,
				workspace_id: c.req.header('x-workspace-id') ?? null,
				client_source: resolveClientSourceLabel(c.req.header('x-client-source')),
				client_build: parseClientBuild(c.req.header('x-client-build')),
				client_version: parseClientVersion(c.req.header('x-client-version')),
				conversation_id: conversationId,
				message_id: target.messageId ?? null,
				file_id: target.fileId ?? null,
				content_length: Number.isFinite(length) ? length : null,
			})
		}
	}
}
