import { isTextMimeType, type SignErrorCategory } from '@maskin/shared'
import { capturePosthogEvent } from './posthog'

interface FileSavedProps {
	workspaceId: string
	fileId: string
	actorId: string
	actorType: 'human' | 'agent'
	fileType: string
	sizeBytes: number
	/** Set when a person accepted agent-proposed changes; every other save is typed. */
	acceptedChange?: {
		proposalId: string
		/** The session that made the proposal, when it came from one. */
		proposalSessionId: string | null
		acceptedCount: number
		/** How many of the accepted changes the person edited before accepting. */
		editedCount: number
	}
}

/**
 * A file's content changed through a save. Sent by the server after the new
 * bytes are stored and the row has committed, never from the browser. The
 * source is fixed here so no request body can set it: typed for an editor
 * save, accepted_change when a person accepted agent-proposed changes.
 *
 * File saves are their own series and are never folded into the object edit
 * baseline. Autosave fires after every pause in typing, so raw counts are for
 * debugging only; the read counts distinct file, person and day for humans.
 */
export async function trackFileSaved(p: FileSavedProps): Promise<void> {
	await capturePosthogEvent('file_saved', p.actorId, {
		workspace_id: p.workspaceId,
		file_id: p.fileId,
		actor_type: p.actorType,
		file_type: p.fileType,
		size_bytes: p.sizeBytes,
		source: p.acceptedChange ? 'accepted_change' : 'typed',
		...(p.acceptedChange
			? {
					proposal_id: p.acceptedChange.proposalId,
					proposal_session_id: p.acceptedChange.proposalSessionId,
					accepted_count: p.acceptedChange.acceptedCount,
					edited_count: p.acceptedChange.editedCount,
				}
			: {}),
	})
}

type DesktopFileMovedProps = {
	workspaceId: string
	actorId: string
	/** to_computer: a workspace file put on the computer. to_maskin: a computer file saved. */
	direction: 'to_computer' | 'to_maskin'
	/** ok, or the category of what went wrong. Never a message, a name or a path. */
	outcome: string
	sizeBytes: number | null
}

/** Size buckets that keep the property low-cardinality; unknown when the size was never read. */
export function desktopFileSizeBucket(sizeBytes: number | null): string {
	if (sizeBytes == null) return 'unknown'
	const MB = 1024 * 1024
	if (sizeBytes < MB) return 'under_1mb'
	if (sizeBytes < 10 * MB) return '1_10mb'
	if (sizeBytes < 50 * MB) return '10_50mb'
	if (sizeBytes <= 100 * MB) return '50_100mb'
	return 'over_100mb'
}

/**
 * A file moved between a workspace and an agent's computer, in either direction, or the
 * attempt failed. Sent by the server after the move has settled. Carries no file name or path.
 */
export async function trackDesktopFileMoved(p: DesktopFileMovedProps): Promise<void> {
	await capturePosthogEvent('desktop_file_moved', p.actorId, {
		workspace_id: p.workspaceId,
		direction: p.direction,
		outcome: p.outcome,
		size_bucket: desktopFileSizeBucket(p.sizeBytes),
	})
}

interface DesignRoundSentProps {
	workspaceId: string
	fileId: string
	actorId: string
	actorType: 'human' | 'agent'
	/** Marked items in the round. */
	changes: number
	/** Of those, the ones that are comments. */
	comments: number
	/** Count per kind, for example { comment: 3 }. Later kinds add their own keys. */
	kinds: Record<string, number>
}

/**
 * A review round that carries design-mode marks was sent. Sent by the server from the round-send
 * path, once, after the round has committed: a replayed retry never reaches it. Counts and the
 * file id only. No comment text, no titles, no element names.
 */
export async function trackDesignRoundSent(p: DesignRoundSentProps): Promise<void> {
	await capturePosthogEvent('design_round_sent', p.actorId, {
		workspace_id: p.workspaceId,
		file_id: p.fileId,
		actor_type: p.actorType,
		changes_count: p.changes,
		comments_count: p.comments,
		kinds: p.kinds,
	})
}

// -- file_write_integrity ------------------------------------------------------

/**
 * One event per create or content-update attempt on the file routes, whether it
 * is written, rejected or fails. Spec: tech spec 6.1 of the binary upload bet.
 * One event with an outcome property gives the failure-rate denominator and the
 * Won metric from a single query. Never carries file names, paths or content.
 */
export const FILE_WRITE_INTEGRITY_EVENT = 'file_write_integrity'

/** Closed list. Every non-2xx on the file routes gets exactly one of these. */
export const FILE_WRITE_ERROR_CLASSES = [
	'invalid_base64',
	'size_mismatch',
	'checksum_mismatch',
	'shrink_blocked',
	'encoding_mismatch',
	'too_large',
	'validation_other',
	'auth',
	'not_found',
	'idempotency_conflict',
	'storage_put_failed',
	'db_error',
	'timeout_or_abort',
	'unknown',
] as const
export type FileWriteErrorClass = (typeof FILE_WRITE_ERROR_CLASSES)[number]

export type FileWriteOutcome = 'written' | 'rejected' | 'failed'
export type FileWriteOp = 'create' | 'update'
/** mcp_inline: the MCP create_file or update_file tool. json: any other caller of the JSON routes. upload: the raw upload routes. */
export type FileWritePath = 'mcp_inline' | 'json' | 'upload'

/** written for a 2xx, failed for a server fault, rejected for every refusal of the request. */
export function fileWriteOutcome(httpStatus: number): FileWriteOutcome {
	if (httpStatus >= 200 && httpStatus < 300) return 'written'
	return httpStatus >= 500 ? 'failed' : 'rejected'
}

const TIMEOUT_NAMES = new Set(['AbortError', 'TimeoutError'])

interface ClassifyInput {
	/** HTTP status the caller saw. */
	status: number
	/** error.code from the API error envelope, when the response had one. */
	code?: string | null
	/** error.message plus the details messages, or the whole MCP error text. Only matched, never sent. */
	text?: string | null
	/** What the handler threw, when it threw. */
	thrown?: unknown
}

/** A node-postgres or postgres.js error carries a SQLSTATE code and a severity. */
function isDatabaseError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false
	const e = err as { name?: unknown; code?: unknown; severity?: unknown }
	return (
		e.name === 'PostgresError' || (typeof e.code === 'string' && typeof e.severity === 'string')
	)
}

/**
 * Maps a failed file write onto the closed error_class list. Order matters: what the handler
 * threw wins, then the machine-readable code, then the status, then the message text. The text
 * patterns exist for the MCP path, where only "API error N: message" survives, and mirror the
 * messages in packages/shared/src/schemas/files.ts (the tests build them from the real schema).
 */
export function classifyFileWriteError(input: ClassifyInput): FileWriteErrorClass {
	const { status, code, thrown } = input
	const text = input.text ?? ''
	if (thrown !== undefined) {
		const name = thrown instanceof Error ? thrown.name : ''
		if (TIMEOUT_NAMES.has(name)) return 'timeout_or_abort'
		if (isDatabaseError(thrown)) return 'db_error'
	}
	switch (code) {
		case 'FILE_SHRINK_BLOCKED':
			return 'shrink_blocked'
		case 'SIZE_MISMATCH':
			return 'size_mismatch'
		case 'CHECKSUM_MISMATCH':
			return 'checksum_mismatch'
		case 'ENCODING_MISMATCH':
			return 'encoding_mismatch'
		case 'FILE_TOO_LARGE':
			return 'too_large'
		case 'IDEMPOTENCY_CONFLICT':
			return 'idempotency_conflict'
	}
	if (status === 401 || status === 403) return 'auth'
	if (status === 404) return 'not_found'
	if (status === 413) return 'too_large'
	if (status === 408 || status === 504 || (status === 503 && /timed out/i.test(text))) {
		return 'timeout_or_abort'
	}
	if (/idempotency/i.test(text)) return 'idempotency_conflict'
	if (/must be base64-encoded/i.test(text)) return 'invalid_base64'
	if (/exceeds \d+ bytes|too large|larger than \d+ ?MB/i.test(text)) return 'too_large'
	if (/would shrink/i.test(text)) return 'shrink_blocked'
	if (/Failed to store file bytes/i.test(text)) return 'storage_put_failed'
	if (/Failed to create file|Failed to update file/i.test(text)) return 'db_error'
	if (status === 400 || status === 409 || status === 415 || status === 422)
		return 'validation_other'
	return 'unknown'
}

/**
 * The MCP file tools rethrow an API failure as a plain "API error N: message" string, so the
 * status and a class can only be read back from that text. Null when the text is not that shape.
 */
export function parseMcpApiError(
	text: string,
): { httpStatus: number; errorClass: FileWriteErrorClass } | null {
	const match = text.match(/API error (\d{3})\b/)
	if (!match) return null
	const httpStatus = Number.parseInt(match[1] as string, 10)
	return { httpStatus, errorClass: classifyFileWriteError({ status: httpStatus, text }) }
}

/** Lowercased extension of a file name, or null. At most 12 characters of [a-z0-9]. */
export function fileExtensionOf(name: string | null | undefined): string | null {
	if (!name) return null
	const dot = name.lastIndexOf('.')
	if (dot <= 0 || dot === name.length - 1) return null
	const ext = name.slice(dot + 1).toLowerCase()
	return /^[a-z0-9]{1,12}$/.test(ext) ? ext : null
}

export interface FileWriteIntegrityProps {
	workspaceId: string
	/** The calling actor. Falls back to the workspace as distinct id when unknown. */
	actorId: string | null
	/** Set only when the caller is an agent. */
	agentActorId: string | null
	sessionId: string | null
	clientSource: string
	outcome: FileWriteOutcome
	op: FileWriteOp
	path: FileWritePath
	fileId: string | null
	fileExtension: string | null
	mimeType: string | null
	/** Raw HTTP body length. */
	requestBytes: number | null
	/** Length of the content string (JSON paths only). */
	receivedChars: number | null
	declaredEncoding: string | null
	/** expected_size_bytes, null when the caller sent none. */
	declaredBytes: number | null
	/** Bytes the content decodes to, null when it does not decode or there was no content. */
	decodedBytes: number | null
	previousSizeBytes: number | null
	newSizeBytes: number | null
	expectedShaGiven: boolean
	/** The caller's size or hash expectation was given and matched what was stored. */
	verified: boolean
	/** Header and tail check result: true, false, null for unchecked types. */
	integrityOk: boolean | null
	shrinkOverridden: boolean
	errorClass: FileWriteErrorClass | null
	errorCode: string | null
	httpStatus: number
}

/** Percentage change from the previous size, one decimal. Null when there was no earlier file or size. */
export function sizeDeltaPct(previous: number | null, next: number | null): number | null {
	if (previous === null || next === null || previous <= 0) return null
	return Math.round(((next - previous) / previous) * 1000) / 10
}

/**
 * Best effort and never throws. Callers do not await it on the request path, so a PostHog outage
 * cannot slow a write.
 */
export async function trackFileWriteIntegrity(p: FileWriteIntegrityProps): Promise<void> {
	try {
		const isBinary = p.mimeType ? !isTextMimeType(p.mimeType) : null
		await capturePosthogEvent(FILE_WRITE_INTEGRITY_EVENT, p.actorId ?? p.workspaceId, {
			workspace_id: p.workspaceId,
			agent_actor_id: p.agentActorId,
			session_id: p.sessionId,
			client_source: p.clientSource,
			outcome: p.outcome,
			op: p.op,
			path: p.path,
			file_id: p.fileId,
			file_extension: p.fileExtension,
			mime_type: p.mimeType,
			is_binary: isBinary,
			request_bytes: p.requestBytes,
			received_chars: p.receivedChars,
			received_chars_mod4: p.receivedChars === null ? null : p.receivedChars % 4,
			declared_encoding: p.declaredEncoding,
			declared_bytes: p.declaredBytes,
			decoded_bytes: p.decodedBytes,
			previous_size_bytes: p.previousSizeBytes,
			new_size_bytes: p.newSizeBytes,
			size_delta_pct: sizeDeltaPct(p.previousSizeBytes, p.newSizeBytes),
			expected_sha_given: p.expectedShaGiven,
			verified: p.verified,
			integrity_ok: p.integrityOk,
			shrink_overridden: p.shrinkOverridden,
			error_class: p.errorClass,
			error_code: p.errorCode,
			http_status: p.httpStatus,
		})
	} catch {
		// Analytics never fails a write.
	}
}

type DocumentSignedProps = {
	workspaceId: string
	/** The person who signed, as the PostHog person. Agents never sign. */
	actorId: string
	/** Signature pages in the signed copy; on a refusal, the pages the original already had. */
	signaturePages: number
	/** True when Confirm was accepted and no signed copy was saved. */
	failed: boolean
	/** True when the original sits on a company record, so a test and a real report can be told apart. */
	onCompany: boolean
	/** Empty on success, otherwise empty_drawing, too_large, encrypted or save_failed. Never message text. */
	errorCategory: SignErrorCategory | ''
}

/**
 * A person signed a PDF on screen, or the attempt was refused after Confirm. Sent once per signing
 * by the server, after the copy is saved or the refusal is settled. Carries counts and flags only:
 * no name, file name, file id or message text. Success event of the screen signature bet.
 */
export async function trackDocumentSigned(p: DocumentSignedProps): Promise<void> {
	await capturePosthogEvent('document_signed', p.actorId, {
		workspace_id: p.workspaceId,
		file_type: 'pdf',
		signature_pages: p.signaturePages,
		failed: p.failed,
		on_company: p.onCompany ? 'yes' : 'no',
		error_category: p.errorCategory,
	})
}
