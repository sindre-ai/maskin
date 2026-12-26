import { type ApiErrorDetail, isTextMimeType } from '@maskin/shared'
import { sha256Hex } from './file-save'

/** A previous file smaller than this is never blocked from shrinking. */
export const SHRINK_MIN_PREV_BYTES = 4096
/** A binary file may not shrink by this percent or more in one write. */
export const SHRINK_BLOCK_PCT_BINARY = 50
/** A text file may not shrink by this percent or more in one write. */
export const SHRINK_BLOCK_PCT_TEXT = 90

/** Base64 text shorter than this is not treated as a retyped binary. */
const BASE64_LOOKALIKE_MIN_CHARS = 64
const BASE64_LOOKALIKE_RE = /^[A-Za-z0-9+/]+={0,2}$/

const RECOVERY_UPLOAD =
	'If you retyped base64, it was probably cut off: upload from the sandbox with the upload-binary-file skill instead.'

export type FileWriteFailureCode =
	| 'FILE_SHRINK_BLOCKED'
	| 'SIZE_MISMATCH'
	| 'CHECKSUM_MISMATCH'
	| 'ENCODING_MISMATCH'

export interface FileWriteFailure {
	code: FileWriteFailureCode
	status: 400 | 409 | 422
	/** Carries the recovery step, because the MCP layer rethrows only the message. */
	message: string
	details?: ApiErrorDetail[]
	suggestion?: string
}

export type FileWriteVerdict =
	| {
			ok: true
			sha256: string
			warnings: string[]
			/** true or false when the type has a header and tail check, null when it is not checked. */
			integrityOk: boolean | null
			/** allow_shrink let through a write the guard would otherwise have blocked. */
			shrinkOverridden: boolean
	  }
	| { ok: false; failure: FileWriteFailure }

export interface FileWriteInput {
	/** The content string as the caller sent it. */
	content: string
	/** How `content` was encoded. */
	encoding: 'utf8' | 'base64'
	/** The bytes that would be stored. */
	bytes: Buffer
	/** The type the file will have after the write: the body's, else the stored row's. */
	mimeType: string
	expectedSizeBytes?: number
	expectedSha256?: string
	/** Set on a content replace: the stored file as it is now, read under the row lock. */
	previous?: { sizeBytes: number }
	allowShrink?: boolean
	/** Skips the encoding and shrink checks (FILE_WRITE_GUARD_DISABLED). */
	guardDisabled?: boolean
}

/** A write the guard refused. Thrown inside the save so the transaction rolls back. */
export class FileWriteRejectedError extends Error {
	constructor(readonly failure: FileWriteFailure) {
		super(failure.message)
		this.name = 'FileWriteRejectedError'
	}
}

export function isFileWriteGuardDisabled(): boolean {
	return process.env.FILE_WRITE_GUARD_DISABLED === '1'
}

function percent(part: number, whole: number): string {
	return `${Math.round((part / whole) * 100)}%`
}

/**
 * Decides whether a file write may go ahead. Pure: no database, no storage.
 * Checks run in this order: encoding_mismatch, size_mismatch, checksum_mismatch,
 * shrink, then integrity (a warning only, never a rejection). The first failure wins.
 */
export function evaluateFileWrite(input: FileWriteInput): FileWriteVerdict {
	const { bytes, mimeType } = input
	const sha256 = sha256Hex(bytes)

	if (!input.guardDisabled && looksLikeRetypedBase64(input, mimeType)) {
		return fail({
			code: 'ENCODING_MISMATCH',
			status: 400,
			message: `The content looks like base64 text but encoding is utf8 and the type is ${mimeType}, so the base64 text itself would be stored as the file. Nothing was changed. Send encoding "base64" with the same content. ${RECOVERY_UPLOAD}`,
			details: [{ field: 'encoding', message: 'content looks like base64', expected: 'base64' }],
			suggestion: 'Set encoding to "base64", or upload from the sandbox.',
		})
	}

	if (input.expectedSizeBytes !== undefined && input.expectedSizeBytes !== bytes.byteLength) {
		return fail(sizeMismatchFailure(input.expectedSizeBytes, bytes.byteLength))
	}

	if (input.expectedSha256 !== undefined && input.expectedSha256.toLowerCase() !== sha256) {
		return fail(checksumMismatchFailure(input.expectedSha256, sha256))
	}

	let shrinkOverridden = false
	if (!input.guardDisabled && input.previous) {
		const blocked = shrinkFailure(input.previous.sizeBytes, bytes.byteLength, mimeType)
		if (blocked) {
			if (!input.allowShrink) return fail(blocked)
			shrinkOverridden = true
		}
	}

	const warnings = integrityWarnings(bytes, mimeType)
	return {
		ok: true,
		sha256,
		warnings,
		integrityOk: isIntegrityChecked(mimeType) ? warnings.length === 0 : null,
		shrinkOverridden,
	}
}

function fail(failure: FileWriteFailure): { ok: false; failure: FileWriteFailure } {
	return { ok: false, failure }
}

function sizeMismatchFailure(expected: number, received: number): FileWriteFailure {
	return {
		code: 'SIZE_MISMATCH',
		status: 422,
		message: `Expected ${expected} bytes but received ${received}. Nothing was stored. The content was probably cut off: send it again in full, or upload from the sandbox with the upload-binary-file skill.`,
		details: [
			{
				field: 'expected_size_bytes',
				message: 'size does not match the content',
				expected: String(expected),
				received: String(received),
			},
		],
		suggestion: 'Upload from the sandbox with the upload-binary-file skill.',
	}
}

function checksumMismatchFailure(expected: string, sha256: string): FileWriteFailure {
	return {
		code: 'CHECKSUM_MISMATCH',
		status: 422,
		message: `The sha256 of the received content (${sha256}) does not match expected_sha256. Nothing was stored. The content was changed or cut off on the way: send it again, or upload from the sandbox with the upload-binary-file skill.`,
		details: [
			{
				field: 'expected_sha256',
				message: 'hash does not match the content',
				expected,
				received: sha256,
			},
		],
		suggestion: 'Upload from the sandbox with the upload-binary-file skill.',
	}
}

export interface StreamedFileWriteInput {
	/** The bytes that were counted and hashed on their way into storage. */
	sizeBytes: number
	sha256: string
	/** The type the file will have after the write. */
	mimeType: string
	expectedSizeBytes?: number
	expectedSha256?: string
	/** The stored file as it is now, read under the row lock. Left out for a new file: no shrink check. */
	previous?: { sizeBytes: number }
	allowShrink?: boolean
	/** Skips the shrink check (FILE_WRITE_GUARD_DISABLED). */
	guardDisabled?: boolean
}

/**
 * The guard for a replace whose bytes were streamed to storage and never held in memory, so only
 * their counted size and sha256 are known. Same checks and messages as evaluateFileWrite, in the
 * same order, minus the two that need the bytes: the base64 look-alike check (the caller sent raw
 * bytes, not text) and the header and tail integrity check (no warnings are produced).
 */
export function evaluateStreamedFileWrite(
	input: StreamedFileWriteInput,
): { ok: true; shrinkOverridden: boolean } | { ok: false; failure: FileWriteFailure } {
	if (input.expectedSizeBytes !== undefined && input.expectedSizeBytes !== input.sizeBytes) {
		return fail(sizeMismatchFailure(input.expectedSizeBytes, input.sizeBytes))
	}
	if (input.expectedSha256 !== undefined && input.expectedSha256.toLowerCase() !== input.sha256) {
		return fail(checksumMismatchFailure(input.expectedSha256, input.sha256))
	}
	let shrinkOverridden = false
	if (!input.guardDisabled && input.previous) {
		const blocked = shrinkFailure(input.previous.sizeBytes, input.sizeBytes, input.mimeType)
		if (blocked) {
			if (!input.allowShrink) return fail(blocked)
			shrinkOverridden = true
		}
	}
	return { ok: true, shrinkOverridden }
}

function looksLikeRetypedBase64(input: FileWriteInput, mimeType: string): boolean {
	return (
		input.encoding === 'utf8' &&
		!isTextMimeType(mimeType) &&
		input.content.length >= BASE64_LOOKALIKE_MIN_CHARS &&
		BASE64_LOOKALIKE_RE.test(input.content)
	)
}

function shrinkFailure(
	previousBytes: number,
	newBytes: number,
	mimeType: string,
): FileWriteFailure | null {
	if (previousBytes < SHRINK_MIN_PREV_BYTES || newBytes >= previousBytes) return null
	const limitPct = isTextMimeType(mimeType) ? SHRINK_BLOCK_PCT_TEXT : SHRINK_BLOCK_PCT_BINARY
	// Integer maths: shrink percent >= limit, without float rounding at the boundary.
	if ((previousBytes - newBytes) * 100 < previousBytes * limitPct) return null
	const shrunkPct = Math.round(((previousBytes - newBytes) / previousBytes) * 100)
	return {
		code: 'FILE_SHRINK_BLOCKED',
		status: 409,
		message: `Update would shrink the file from ${previousBytes} to ${newBytes} bytes (${shrunkPct}%). Nothing was changed. If this is intended, retry with allow_shrink=true. ${RECOVERY_UPLOAD}`,
		details: [
			{
				field: 'content',
				message: `previous ${previousBytes} bytes, new ${newBytes} bytes`,
				expected: `more than ${100 - limitPct}% of the previous size`,
				received: `${percent(newBytes, previousBytes)} of the previous size`,
			},
		],
		suggestion: 'Retry with allow_shrink=true if the shrink is intended.',
	}
}

// -- Integrity: header and tail checks, warning only ---------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const ZIP_EMPTY_ARCHIVE = Buffer.from([0x50, 0x4b, 0x05, 0x06])
// 22 bytes of end-of-central-directory record plus a comment of up to 65535 bytes.
const ZIP_TAIL_BYTES = 22 + 65_535
const PDF_TAIL_BYTES = 1024

const ZIP_MIME_TYPES = new Set([
	'application/zip',
	'application/x-zip-compressed',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])

function startsWith(bytes: Buffer, prefix: Buffer): boolean {
	return bytes.length >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix)
}

function truncated(label: string, bytes: Buffer, what: string): string {
	return `This ${label} looks incomplete (${bytes.byteLength} bytes): ${what}. It was stored anyway. If it was meant to be complete, it was probably cut off: upload it from the sandbox with the upload-binary-file skill.`
}

/** Whether integrityWarnings has a header and tail check for this type. */
function isIntegrityChecked(mimeType: string): boolean {
	const mime = mimeType.toLowerCase()
	return (
		mime === 'image/png' ||
		mime === 'image/jpeg' ||
		mime === 'image/gif' ||
		mime === 'application/pdf' ||
		ZIP_MIME_TYPES.has(mime)
	)
}

/** Strings describing a file that is not a whole file of its declared type. Empty when fine or unchecked. */
function integrityWarnings(bytes: Buffer, mimeType: string): string[] {
	const mime = mimeType.toLowerCase()
	if (mime === 'image/png') {
		if (!startsWith(bytes, PNG_SIGNATURE)) {
			return [truncated('PNG', bytes, 'the PNG header is missing')]
		}
		// The last chunk is IEND: 4 length bytes, "IEND", 4 CRC bytes.
		if (
			bytes.length < 12 ||
			bytes.subarray(bytes.length - 8, bytes.length - 4).toString('latin1') !== 'IEND'
		) {
			return [truncated('PNG', bytes, 'it does not end with the IEND chunk')]
		}
		return []
	}
	if (mime === 'image/jpeg') {
		if (!(bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) {
			return [truncated('JPEG', bytes, 'the JPEG header is missing')]
		}
		if (!(bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9)) {
			return [truncated('JPEG', bytes, 'it does not end with the end-of-image marker')]
		}
		return []
	}
	if (mime === 'image/gif') {
		const head = bytes.subarray(0, 6).toString('latin1')
		if (head !== 'GIF87a' && head !== 'GIF89a') {
			return [truncated('GIF', bytes, 'the GIF header is missing')]
		}
		if (bytes[bytes.length - 1] !== 0x3b) {
			return [truncated('GIF', bytes, 'it does not end with the GIF trailer')]
		}
		return []
	}
	if (mime === 'application/pdf') {
		if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
			return [truncated('PDF', bytes, 'the PDF header is missing')]
		}
		if (!bytes.subarray(-PDF_TAIL_BYTES).toString('latin1').includes('%%EOF')) {
			return [truncated('PDF', bytes, 'there is no %%EOF marker at the end')]
		}
		return []
	}
	if (ZIP_MIME_TYPES.has(mime)) {
		if (!startsWith(bytes, ZIP_LOCAL_HEADER) && !startsWith(bytes, ZIP_EMPTY_ARCHIVE)) {
			return [truncated('zip-based file', bytes, 'the zip header is missing')]
		}
		if (bytes.subarray(-ZIP_TAIL_BYTES).lastIndexOf(ZIP_EMPTY_ARCHIVE) === -1) {
			return [truncated('zip-based file', bytes, 'the zip end-of-archive record is missing')]
		}
		return []
	}
	return []
}
