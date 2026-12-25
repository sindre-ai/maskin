import type { Context, MiddlewareHandler } from 'hono'
import { resolveClientSourceLabel } from '../request-timing'
import {
	type FileWriteOp,
	type FileWritePath,
	classifyFileWriteError,
	fileExtensionOf,
	fileWriteOutcome,
	trackFileWriteIntegrity,
} from './file-events'

// Emits exactly one file_write_integrity event per create or content update attempt on the JSON
// file routes, whatever the outcome. It wraps the whole handler, so a validation failure that
// never reaches the handler, a refusal, a thrown error and a success all land the same way, and
// no return path can forget the event. The handler only adds what the request cannot know: the
// stored file and its sizes (see noteFileWrite).

/** What the handler knows after it ran. Everything is optional: a failed write may know nothing. */
export interface FileWriteNote {
	fileId?: string
	workspaceId?: string
	/** Used for the lowercased extension only. The name itself is never sent. */
	fileName?: string
	mimeType?: string
	previousSizeBytes?: number
	newSizeBytes?: number
	/** Hex sha256 of the stored bytes, to check the caller's expected_sha256 against. */
	storedSha256?: string
	/** The overwrite guard's header and tail check: true, false, or leave unset for unchecked types. */
	integrityOk?: boolean
	/** allow_shrink was used on a write the guard would have blocked. */
	shrinkOverridden?: boolean
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const notes = new WeakMap<Request, FileWriteNote>()

/** Add facts to the attempt in flight. A no-op outside a traced request. */
export function noteFileWrite(c: { req: { raw: Request } }, note: FileWriteNote): void {
	const current = notes.get(c.req.raw)
	if (current) Object.assign(current, note)
}

interface RequestFacts {
	requestBytes: number | null
	/** False for a metadata-only PATCH. Unreadable bodies count as content, so no attempt is lost. */
	carriesContent: boolean
	receivedChars: number | null
	declaredEncoding: string | null
	declaredBytes: number | null
	decodedBytes: number | null
	expectedSha256: string | null
	name: string | null
	mimeType: string | null
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

function decodedLength(content: string, encoding: string): number | null {
	if (encoding === 'base64') {
		if (content.length % 4 !== 0 || !BASE64_RE.test(content)) return null
		const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0
		return (content.length * 3) / 4 - padding
	}
	return Buffer.byteLength(content, 'utf8')
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/**
 * Reads the body through Hono's body cache, so the route's own validator reads it again for free.
 * Never throws.
 */
async function readRequestFacts(c: Context): Promise<RequestFacts> {
	const facts: RequestFacts = {
		requestBytes: null,
		carriesContent: true,
		receivedChars: null,
		declaredEncoding: null,
		declaredBytes: null,
		decodedBytes: null,
		expectedSha256: null,
		name: null,
		mimeType: null,
	}
	try {
		const buf = await c.req.arrayBuffer()
		facts.requestBytes = buf.byteLength
		const body: unknown = JSON.parse(Buffer.from(buf).toString('utf8'))
		if (!body || typeof body !== 'object' || Array.isArray(body)) return facts
		const b = body as Record<string, unknown>
		facts.carriesContent = 'content' in b || 'edits' in b
		facts.name = str(b.name)
		facts.mimeType = str(b.mime_type)
		facts.expectedSha256 = str(b.expected_sha256)
		if (typeof b.expected_size_bytes === 'number' && Number.isInteger(b.expected_size_bytes)) {
			facts.declaredBytes = b.expected_size_bytes
		}
		if (typeof b.content === 'string') {
			facts.receivedChars = b.content.length
			facts.declaredEncoding = b.encoding === 'base64' ? 'base64' : 'utf8'
			facts.decodedBytes = decodedLength(b.content, facts.declaredEncoding)
		}
	} catch {
		// An unreadable body is still an attempt. It fails validation and is classified from the response.
	}
	return facts
}

/** The error envelope's code, and every message in it, for classification. */
async function readErrorBody(res: Response): Promise<{ code: string | null; text: string }> {
	try {
		const json = (await res.clone().json()) as {
			error?: { code?: unknown; message?: unknown; details?: { message?: unknown }[] }
		}
		const err = json?.error
		const parts = [err?.message, ...(err?.details ?? []).map((d) => d?.message)]
		return {
			code: typeof err?.code === 'string' ? err.code : null,
			text: parts.filter((p): p is string => typeof p === 'string').join(' | '),
		}
	} catch {
		return { code: null, text: '' }
	}
}

/**
 * Mount before the route: app.use('/', fileWriteTrace('create')) and
 * app.use('/:id', fileWriteTrace('update')). Other methods and paths pass straight through.
 * The event is fire and forget and never changes the response.
 */
export function fileWriteTrace(op: FileWriteOp): MiddlewareHandler {
	const method = op === 'create' ? 'POST' : 'PATCH'
	return async (c, next) => {
		if (c.req.method !== method) return next()
		if (op === 'update' && !UUID_RE.test(c.req.param('id') ?? '')) return next()

		const facts = await readRequestFacts(c)
		// A metadata-only PATCH (rename, tags, annotations) is not a content write. The viewer
		// autosaves annotations, so counting those would bury the metric.
		if (op === 'update' && !facts.carriesContent) return next()

		return traced(c, next, op, facts)
	}
}

/**
 * Same event for the raw upload routes, POST /upload (create) and PUT /:id/upload (replace).
 * The body is the file itself and is streamed, so this never reads it: everything it knows comes
 * from the query and the Content-Length header. Mount before the route:
 * app.post('/upload', fileUploadTrace('create')) and app.put('/:id/upload', fileUploadTrace('update')).
 */
export function fileUploadTrace(op: FileWriteOp): MiddlewareHandler {
	const method = op === 'create' ? 'POST' : 'PUT'
	return async (c, next) => {
		if (c.req.method !== method) return next()
		if (op === 'update' && !UUID_RE.test(c.req.param('id') ?? '')) return next()
		return traced(c, next, op, readUploadFacts(c), 'upload')
	}
}

/** What an upload request says before its body is read. Query values are only trusted when well formed. */
function readUploadFacts(c: Context): RequestFacts {
	const announced = Number(c.req.header('content-length'))
	const declared = c.req.query('expected_size_bytes')
	const sha = c.req.query('expected_sha256')
	return {
		requestBytes: Number.isSafeInteger(announced) && announced >= 0 ? announced : null,
		carriesContent: true,
		receivedChars: null,
		declaredEncoding: null,
		declaredBytes: declared && /^\d{1,15}$/.test(declared) ? Number(declared) : null,
		decodedBytes: null,
		expectedSha256: sha && /^[0-9a-f]{64}$/i.test(sha) ? sha : null,
		name: str(c.req.query('name')),
		mimeType: str(c.req.query('mime_type')),
	}
}

async function traced(
	c: Context,
	next: () => Promise<void>,
	op: FileWriteOp,
	facts: RequestFacts,
	path?: FileWritePath,
): Promise<void> {
	const note: FileWriteNote = {}
	notes.set(c.req.raw, note)
	let escaped: { error: unknown } | undefined
	try {
		await next()
	} catch (err) {
		escaped = { error: err }
		throw err
	} finally {
		try {
			await emit(
				c,
				op,
				facts,
				note,
				escaped ? { error: escaped.error, status: 500 } : undefined,
				path,
			)
		} catch {
			// Analytics never fails a write.
		}
		notes.delete(c.req.raw)
	}
}

async function emit(
	c: Context,
	op: FileWriteOp,
	facts: RequestFacts,
	note: FileWriteNote,
	escaped: { error: unknown; status: number } | undefined,
	pathOverride?: FileWritePath,
): Promise<void> {
	// An error that left the handler unhandled is a 500 whatever the default response says. One
	// the app's onError turned into a response is still on c.error.
	const thrown = escaped ? escaped.error : c.error
	const status = escaped ? escaped.status : c.res.status
	const outcome = fileWriteOutcome(status)
	const failed = outcome !== 'written'
	const { code, text } = failed ? await readErrorBody(c.res) : { code: null, text: '' }

	const workspaceId = note.workspaceId ?? c.req.header('x-workspace-id') ?? ''
	const actorId = (c.get('actorId') as string | undefined) ?? null
	const sessionId =
		((c.get('apiKeySessionId') as string | null | undefined) ??
			(c.get('maskinSessionId') as string | undefined)) ||
		null
	const clientSource = resolveClientSourceLabel(c.req.header('x-client-source'))

	const sizeExpected = facts.declaredBytes !== null
	const shaExpected = facts.expectedSha256 !== null
	const verified =
		outcome === 'written' &&
		(sizeExpected || shaExpected) &&
		(!sizeExpected || facts.declaredBytes === note.newSizeBytes) &&
		(!shaExpected || facts.expectedSha256?.toLowerCase() === note.storedSha256)

	void trackFileWriteIntegrity({
		workspaceId,
		actorId,
		agentActorId: c.get('actorType') === 'agent' ? actorId : null,
		sessionId,
		clientSource,
		outcome,
		op,
		path: pathOverride ?? (clientSource === 'mcp' ? 'mcp_inline' : 'json'),
		fileId: note.fileId ?? null,
		fileExtension: fileExtensionOf(note.fileName ?? facts.name),
		mimeType: note.mimeType ?? facts.mimeType,
		requestBytes: facts.requestBytes,
		receivedChars: facts.receivedChars,
		declaredEncoding: facts.declaredEncoding,
		declaredBytes: facts.declaredBytes,
		decodedBytes: facts.decodedBytes,
		previousSizeBytes: note.previousSizeBytes ?? null,
		newSizeBytes: outcome === 'written' ? (note.newSizeBytes ?? null) : null,
		expectedShaGiven: shaExpected,
		verified,
		integrityOk: note.integrityOk ?? null,
		shrinkOverridden: note.shrinkOverridden ?? false,
		errorClass: failed ? classifyFileWriteError({ status, code, text, thrown }) : null,
		errorCode: code,
		httpStatus: status,
	})
}
