import { createFileSchema } from '@maskin/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => {}),
}))

import {
	FILE_WRITE_ERROR_CLASSES,
	FILE_WRITE_INTEGRITY_EVENT,
	type FileWriteIntegrityProps,
	classifyFileWriteError,
	fileExtensionOf,
	fileWriteOutcome,
	parseMcpApiError,
	sizeDeltaPct,
	trackFileWriteIntegrity,
} from '../../../lib/analytics/file-events'
import { capturePosthogEvent } from '../../../lib/analytics/posthog'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'

/** The API error text a failed schema parse gets, built from the real schema so the test follows it. */
function schemaErrorText(body: Record<string, unknown>): string {
	const result = createFileSchema.safeParse(body)
	if (result.success) throw new Error('expected the body to fail validation')
	return result.error.issues.map((i) => i.message).join(' | ')
}

describe('classifyFileWriteError', () => {
	const base = { name: 'a.png', mime_type: 'image/png' }

	it('names a base64 cut-off from the real schema message', () => {
		const text = schemaErrorText({ ...base, content: 'QUJDREVG'.slice(0, 7), encoding: 'base64' })
		expect(classifyFileWriteError({ status: 400, code: 'VALIDATION_ERROR', text })).toBe(
			'invalid_base64',
		)
	})

	it('names an oversize file from the real schema message', () => {
		const text = schemaErrorText({
			...base,
			content: Buffer.alloc(11 * 1024 * 1024).toString('base64'),
			encoding: 'base64',
		})
		expect(classifyFileWriteError({ status: 400, code: 'VALIDATION_ERROR', text })).toBe(
			'too_large',
		)
	})

	it('files any other schema failure under validation_other', () => {
		const text = schemaErrorText({ mime_type: 'text/markdown', content: 'x' })
		expect(classifyFileWriteError({ status: 400, code: 'VALIDATION_ERROR', text })).toBe(
			'validation_other',
		)
	})

	it('reads the guard error codes', () => {
		const cases: [string, number, string][] = [
			['FILE_SHRINK_BLOCKED', 409, 'shrink_blocked'],
			['SIZE_MISMATCH', 422, 'size_mismatch'],
			['CHECKSUM_MISMATCH', 422, 'checksum_mismatch'],
			['ENCODING_MISMATCH', 400, 'encoding_mismatch'],
			['FILE_TOO_LARGE', 413, 'too_large'],
		]
		for (const [code, status, expected] of cases) {
			expect(classifyFileWriteError({ status, code })).toBe(expected)
		}
	})

	it('reads status for auth, not found and size', () => {
		expect(classifyFileWriteError({ status: 401 })).toBe('auth')
		expect(classifyFileWriteError({ status: 403 })).toBe('auth')
		expect(classifyFileWriteError({ status: 404 })).toBe('not_found')
		expect(classifyFileWriteError({ status: 413 })).toBe('too_large')
	})

	it('names storage, database and timeout failures', () => {
		expect(classifyFileWriteError({ status: 500, text: 'Failed to store file bytes' })).toBe(
			'storage_put_failed',
		)
		expect(classifyFileWriteError({ status: 500, text: 'Failed to create file' })).toBe('db_error')
		expect(
			classifyFileWriteError({
				status: 500,
				thrown: Object.assign(new Error('x'), { name: 'PostgresError' }),
			}),
		).toBe('db_error')
		expect(
			classifyFileWriteError({
				status: 500,
				thrown: Object.assign(new Error('x'), { name: 'AbortError' }),
			}),
		).toBe('timeout_or_abort')
		expect(classifyFileWriteError({ status: 503, text: 'Timed out waiting for the file' })).toBe(
			'timeout_or_abort',
		)
		expect(classifyFileWriteError({ status: 504 })).toBe('timeout_or_abort')
	})

	it('names an idempotency clash', () => {
		expect(
			classifyFileWriteError({ status: 409, text: 'Idempotency key reused with a different body' }),
		).toBe('idempotency_conflict')
	})

	it('falls back to unknown, and only returns classes from the closed list', () => {
		expect(classifyFileWriteError({ status: 500 })).toBe('unknown')
		expect(classifyFileWriteError({ status: 500, thrown: new Error('boom') })).toBe('unknown')
		const samples = [
			classifyFileWriteError({ status: 418 }),
			classifyFileWriteError({ status: 400 }),
			classifyFileWriteError({ status: 409 }),
		]
		for (const s of samples) expect(FILE_WRITE_ERROR_CLASSES).toContain(s)
	})
})

describe('parseMcpApiError', () => {
	it('reads the status and a class out of the text the MCP tools rethrow', () => {
		expect(
			parseMcpApiError(
				'API error 400: Request validation failed. Fields: content: Content must be base64-encoded (received 15001 characters; length is not a multiple of 4)',
			),
		).toEqual({ httpStatus: 400, errorClass: 'invalid_base64' })
		expect(
			parseMcpApiError(
				'API error 409: Update would shrink the file from 81920 to 1792 bytes (98%). Nothing was changed.',
			),
		).toEqual({ httpStatus: 409, errorClass: 'shrink_blocked' })
		expect(parseMcpApiError('API error 404: File not found')).toEqual({
			httpStatus: 404,
			errorClass: 'not_found',
		})
		expect(parseMcpApiError('API error 500: Failed to store file bytes')).toEqual({
			httpStatus: 500,
			errorClass: 'storage_put_failed',
		})
	})

	it('returns null for text that is not an API error', () => {
		expect(parseMcpApiError('update_objects wrote nothing')).toBeNull()
		expect(parseMcpApiError('')).toBeNull()
	})
})

describe('small helpers', () => {
	it('maps status to outcome', () => {
		expect(fileWriteOutcome(200)).toBe('written')
		expect(fileWriteOutcome(201)).toBe('written')
		expect(fileWriteOutcome(400)).toBe('rejected')
		expect(fileWriteOutcome(409)).toBe('rejected')
		expect(fileWriteOutcome(500)).toBe('failed')
		expect(fileWriteOutcome(503)).toBe('failed')
	})

	it('reads a lowercased extension and nothing else from a name', () => {
		expect(fileExtensionOf('Budget.XLSX')).toBe('xlsx')
		expect(fileExtensionOf('archive.tar.gz')).toBe('gz')
		expect(fileExtensionOf('README')).toBeNull()
		expect(fileExtensionOf('.env')).toBeNull()
		expect(fileExtensionOf('trailing.')).toBeNull()
		expect(fileExtensionOf('weird.ext with space')).toBeNull()
		expect(fileExtensionOf(null)).toBeNull()
	})

	it('computes the size change as a percentage with one decimal', () => {
		expect(sizeDeltaPct(81920, 1792)).toBe(-97.8)
		expect(sizeDeltaPct(100, 150)).toBe(50)
		expect(sizeDeltaPct(null, 10)).toBeNull()
		expect(sizeDeltaPct(0, 10)).toBeNull()
		expect(sizeDeltaPct(10, null)).toBeNull()
	})
})

describe('trackFileWriteIntegrity', () => {
	beforeEach(() => {
		vi.mocked(capturePosthogEvent).mockClear()
	})

	function props(overrides: Partial<FileWriteIntegrityProps> = {}): FileWriteIntegrityProps {
		return {
			workspaceId: WORKSPACE_ID,
			actorId: ACTOR_ID,
			agentActorId: ACTOR_ID,
			sessionId: 'session-1',
			clientSource: 'mcp',
			outcome: 'written',
			op: 'update',
			path: 'mcp_inline',
			fileId: '33333333-3333-4333-8333-333333333333',
			fileExtension: 'png',
			mimeType: 'image/png',
			requestBytes: 1234,
			receivedChars: 1001,
			declaredEncoding: 'base64',
			declaredBytes: null,
			decodedBytes: 750,
			previousSizeBytes: 81920,
			newSizeBytes: 1792,
			expectedShaGiven: false,
			verified: false,
			integrityOk: null,
			shrinkOverridden: false,
			errorClass: null,
			errorCode: null,
			httpStatus: 200,
			...overrides,
		}
	}

	it('sends one event with every property from the spec, keyed on the actor', async () => {
		await trackFileWriteIntegrity(props())
		expect(capturePosthogEvent).toHaveBeenCalledTimes(1)
		const [event, distinctId, sent] = vi.mocked(capturePosthogEvent).mock.calls[0] as [
			string,
			string,
			Record<string, unknown>,
		]
		expect(event).toBe(FILE_WRITE_INTEGRITY_EVENT)
		expect(event).toBe('file_write_integrity')
		expect(distinctId).toBe(ACTOR_ID)
		expect(Object.keys(sent).sort()).toEqual(
			[
				'agent_actor_id',
				'client_source',
				'declared_bytes',
				'declared_encoding',
				'decoded_bytes',
				'error_class',
				'error_code',
				'expected_sha_given',
				'file_extension',
				'file_id',
				'http_status',
				'integrity_ok',
				'is_binary',
				'mime_type',
				'new_size_bytes',
				'op',
				'outcome',
				'path',
				'previous_size_bytes',
				'received_chars',
				'received_chars_mod4',
				'request_bytes',
				'session_id',
				'shrink_overridden',
				'size_delta_pct',
				'verified',
				'workspace_id',
			].sort(),
		)
		expect(sent).toMatchObject({
			is_binary: true,
			received_chars_mod4: 1,
			size_delta_pct: -97.8,
			outcome: 'written',
		})
	})

	it('falls back to the workspace as distinct id and never throws', async () => {
		await trackFileWriteIntegrity(props({ actorId: null }))
		expect(vi.mocked(capturePosthogEvent).mock.calls[0]?.[1]).toBe(WORKSPACE_ID)

		vi.mocked(capturePosthogEvent).mockRejectedValueOnce(new Error('posthog down'))
		await expect(trackFileWriteIntegrity(props())).resolves.toBeUndefined()
	})

	it('carries the error class on a failed write and null content fields on a create failure', async () => {
		await trackFileWriteIntegrity(
			props({
				outcome: 'rejected',
				op: 'create',
				fileId: null,
				previousSizeBytes: null,
				newSizeBytes: null,
				receivedChars: null,
				errorClass: 'invalid_base64',
				errorCode: 'VALIDATION_ERROR',
				httpStatus: 400,
			}),
		)
		const sent = vi.mocked(capturePosthogEvent).mock.calls[0]?.[2] as Record<string, unknown>
		expect(sent).toMatchObject({
			outcome: 'rejected',
			file_id: null,
			received_chars_mod4: null,
			size_delta_pct: null,
			error_class: 'invalid_base64',
			http_status: 400,
		})
	})
})
