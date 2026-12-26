import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../lib/file-save'
import {
	type FileWriteInput,
	SHRINK_BLOCK_PCT_BINARY,
	SHRINK_BLOCK_PCT_TEXT,
	SHRINK_MIN_PREV_BYTES,
	evaluateFileWrite,
	evaluateStreamedFileWrite,
} from '../../lib/file-write-guard'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])

/** A PNG-shaped file: signature, filler, IEND. The guard reads the ends, not the pixels. */
function fakePng(totalBytes: number): Buffer {
	const filler = Buffer.alloc(totalBytes - PNG_SIGNATURE.length - PNG_IEND.length, 0x07)
	return Buffer.concat([PNG_SIGNATURE, filler, PNG_IEND])
}

function write(overrides: Partial<FileWriteInput> & { bytes: Buffer }): FileWriteInput {
	return {
		content: overrides.bytes.toString('base64'),
		encoding: 'base64',
		mimeType: 'application/octet-stream',
		...overrides,
	}
}

function failureOf(input: FileWriteInput) {
	const verdict = evaluateFileWrite(input)
	if (verdict.ok) throw new Error('expected the write to be refused')
	return verdict.failure
}

describe('evaluateFileWrite shrink check', () => {
	it('uses the thresholds from the spec', () => {
		expect(SHRINK_MIN_PREV_BYTES).toBe(4096)
		expect(SHRINK_BLOCK_PCT_BINARY).toBe(50)
		expect(SHRINK_BLOCK_PCT_TEXT).toBe(90)
	})

	// previous size, new size, mime type, whether the write is refused
	const cases: [string, number, number, string, boolean][] = [
		['previous file of 4095 bytes is never blocked', 4095, 1, 'application/octet-stream', false],
		['previous file of 4096 bytes can be blocked', 4096, 1, 'application/octet-stream', true],
		['binary shrunk by 49.9% passes', 10_000, 5_010, 'application/octet-stream', false],
		['binary shrunk by exactly 50% is blocked', 10_000, 5_000, 'application/octet-stream', true],
		['text shrunk by 89.9% passes', 10_000, 1_010, 'text/markdown', false],
		['text shrunk by exactly 90% is blocked', 10_000, 1_000, 'text/markdown', true],
		['text shrunk by 60% passes (only binary blocks at 50%)', 10_000, 4_000, 'text/plain', false],
		['a file that grows passes', 10_000, 20_000, 'application/octet-stream', false],
		['the same size passes', 10_000, 10_000, 'application/octet-stream', false],
	]

	it.each(cases)('%s', (_name, previous, next, mimeType, blocked) => {
		// Spaces are not in the base64 alphabet, so these cases exercise the shrink check only.
		const result = evaluateFileWrite({
			content: ' '.repeat(next),
			encoding: 'utf8',
			bytes: Buffer.alloc(next, 0x20),
			mimeType,
			previous: { sizeBytes: previous },
		})
		expect(result.ok).toBe(!blocked)
	})

	it('blocks the real incident: an 80 KB PNG replaced by 1,792 bytes', () => {
		const failure = failureOf(
			write({
				bytes: fakePng(1792),
				mimeType: 'image/png',
				previous: { sizeBytes: 81_920 },
			}),
		)
		expect(failure.code).toBe('FILE_SHRINK_BLOCKED')
		expect(failure.status).toBe(409)
		expect(failure.message).toContain('from 81920 to 1792 bytes (98%)')
		expect(failure.message).toContain('Nothing was changed')
		expect(failure.message).toContain('allow_shrink=true')
		expect(failure.message).toContain('upload-binary-file')
	})

	it('lets the same write through with allow_shrink', () => {
		const verdict = evaluateFileWrite(
			write({
				bytes: fakePng(1792),
				mimeType: 'image/png',
				previous: { sizeBytes: 81_920 },
				allowShrink: true,
			}),
		)
		expect(verdict.ok).toBe(true)
	})

	it('skips the shrink check when the guard is disabled', () => {
		const verdict = evaluateFileWrite(
			write({
				bytes: fakePng(1792),
				mimeType: 'image/png',
				previous: { sizeBytes: 81_920 },
				guardDisabled: true,
			}),
		)
		expect(verdict.ok).toBe(true)
	})

	it('does not check the shrink on a create (no previous file)', () => {
		expect(evaluateFileWrite(write({ bytes: fakePng(1792), mimeType: 'image/png' })).ok).toBe(true)
	})
})

describe('evaluateFileWrite encoding check', () => {
	const b64 = Buffer.alloc(300, 0x61).toString('base64')

	it('refuses base64 text sent as utf8 for a binary type', () => {
		const failure = failureOf({
			content: b64,
			encoding: 'utf8',
			bytes: Buffer.from(b64, 'utf8'),
			mimeType: 'image/png',
		})
		expect(failure.code).toBe('ENCODING_MISMATCH')
		expect(failure.status).toBe(400)
		expect(failure.message).toContain('encoding "base64"')
	})

	it('passes the same content declared as base64', () => {
		expect(evaluateFileWrite(write({ bytes: Buffer.from(b64, 'base64'), content: b64 })).ok).toBe(
			true,
		)
	})

	it('passes base64-looking text for a text type', () => {
		expect(
			evaluateFileWrite({
				content: b64,
				encoding: 'utf8',
				bytes: Buffer.from(b64, 'utf8'),
				mimeType: 'text/plain',
			}).ok,
		).toBe(true)
	})

	it('passes an SVG sent as utf8 under image/svg+xml', () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect/></svg>'
		expect(
			evaluateFileWrite({
				content: svg,
				encoding: 'utf8',
				bytes: Buffer.from(svg, 'utf8'),
				mimeType: 'image/svg+xml',
			}).ok,
		).toBe(true)
	})

	it('passes alphabet-only text shorter than 64 characters', () => {
		const short = 'a'.repeat(63)
		expect(
			evaluateFileWrite({
				content: short,
				encoding: 'utf8',
				bytes: Buffer.from(short, 'utf8'),
				mimeType: 'image/png',
			}).ok,
		).toBe(true)
	})

	it('refuses 64 characters of base64 alphabet for a binary type', () => {
		const sixtyFour = 'a'.repeat(64)
		expect(
			failureOf({
				content: sixtyFour,
				encoding: 'utf8',
				bytes: Buffer.from(sixtyFour, 'utf8'),
				mimeType: 'application/pdf',
			}).code,
		).toBe('ENCODING_MISMATCH')
	})

	it('skips the check when the guard is disabled', () => {
		expect(
			evaluateFileWrite({
				content: b64,
				encoding: 'utf8',
				bytes: Buffer.from(b64, 'utf8'),
				mimeType: 'image/png',
				guardDisabled: true,
			}).ok,
		).toBe(true)
	})
})

describe('evaluateFileWrite size and checksum checks', () => {
	const bytes = Buffer.from('hello world, this is a file')

	it('passes when both expected values match', () => {
		const verdict = evaluateFileWrite({
			content: bytes.toString('utf8'),
			encoding: 'utf8',
			bytes,
			mimeType: 'text/plain',
			expectedSizeBytes: bytes.byteLength,
			expectedSha256: sha256Hex(bytes),
		})
		expect(verdict).toMatchObject({ ok: true, sha256: sha256Hex(bytes), warnings: [] })
	})

	it('refuses a wrong size with 422 SIZE_MISMATCH', () => {
		const failure = failureOf({
			content: bytes.toString('utf8'),
			encoding: 'utf8',
			bytes,
			mimeType: 'text/plain',
			expectedSizeBytes: bytes.byteLength + 1,
		})
		expect(failure.code).toBe('SIZE_MISMATCH')
		expect(failure.status).toBe(422)
		expect(failure.message).toContain(`Expected ${bytes.byteLength + 1} bytes`)
		expect(failure.message).toContain('Nothing was stored')
	})

	it('refuses a wrong hash with 422 CHECKSUM_MISMATCH', () => {
		const failure = failureOf({
			content: bytes.toString('utf8'),
			encoding: 'utf8',
			bytes,
			mimeType: 'text/plain',
			expectedSha256: 'a'.repeat(64),
		})
		expect(failure.code).toBe('CHECKSUM_MISMATCH')
		expect(failure.status).toBe(422)
		expect(failure.message).toContain('Nothing was stored')
	})

	it('reports the size before the hash when both are wrong', () => {
		expect(
			failureOf({
				content: bytes.toString('utf8'),
				encoding: 'utf8',
				bytes,
				mimeType: 'text/plain',
				expectedSizeBytes: 1,
				expectedSha256: 'a'.repeat(64),
			}).code,
		).toBe('SIZE_MISMATCH')
	})

	it('still checks size and hash when the guard is disabled', () => {
		expect(
			failureOf({
				content: bytes.toString('utf8'),
				encoding: 'utf8',
				bytes,
				mimeType: 'text/plain',
				expectedSizeBytes: 1,
				guardDisabled: true,
			}).code,
		).toBe('SIZE_MISMATCH')
	})
})

describe('evaluateFileWrite integrity warnings', () => {
	function warningsFor(bytes: Buffer, mimeType: string): string[] {
		const verdict = evaluateFileWrite(write({ bytes, mimeType }))
		if (!verdict.ok) throw new Error('integrity must never refuse a write')
		return verdict.warnings
	}

	it('has no warning for a whole PNG', () => {
		expect(warningsFor(fakePng(80_000), 'image/png')).toEqual([])
	})

	it('warns for a valid PNG cut to 1,792 bytes', () => {
		const warnings = warningsFor(fakePng(80_000).subarray(0, 1792), 'image/png')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain('IEND')
		expect(warnings[0]).toContain('1792 bytes')
	})

	it('warns for a PNG with no header', () => {
		expect(warningsFor(Buffer.alloc(500, 1), 'image/png')[0]).toContain('header is missing')
	})

	it('checks JPEG start and end markers', () => {
		const whole = Buffer.concat([
			Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
			Buffer.alloc(100),
			Buffer.from([0xff, 0xd9]),
		])
		expect(warningsFor(whole, 'image/jpeg')).toEqual([])
		expect(warningsFor(whole.subarray(0, 50), 'image/jpeg')).toHaveLength(1)
	})

	it('checks GIF header and trailer', () => {
		const whole = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40), Buffer.from([0x3b])])
		expect(warningsFor(whole, 'image/gif')).toEqual([])
		expect(warningsFor(whole.subarray(0, 30), 'image/gif')).toHaveLength(1)
	})

	it('checks PDF header and %%EOF', () => {
		const whole = Buffer.from(`%PDF-1.7\n${'x'.repeat(5000)}\n%%EOF\n`)
		expect(warningsFor(whole, 'application/pdf')).toEqual([])
		expect(warningsFor(whole.subarray(0, 3000), 'application/pdf')).toHaveLength(1)
	})

	it('checks the zip end-of-central-directory record for xlsx, docx, pptx and zip', () => {
		const eocd = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)])
		const whole = Buffer.concat([
			Buffer.from([0x50, 0x4b, 0x03, 0x04]),
			Buffer.alloc(5000, 9),
			eocd,
		])
		const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		for (const mime of [xlsx, 'application/zip']) {
			expect(warningsFor(whole, mime)).toEqual([])
			expect(warningsFor(whole.subarray(0, 3000), mime)).toHaveLength(1)
		}
	})

	it('does not check other types', () => {
		expect(warningsFor(Buffer.alloc(10, 1), 'video/mp4')).toEqual([])
	})
})

describe('evaluateFileWrite integrity and override flags', () => {
	function okVerdict(input: FileWriteInput) {
		const verdict = evaluateFileWrite(input)
		if (!verdict.ok) throw new Error('expected the write to go through')
		return verdict
	}

	it('reports integrityOk true for a whole PNG, false for a cut one, null for an unchecked type', () => {
		expect(okVerdict(write({ bytes: fakePng(5000), mimeType: 'image/png' })).integrityOk).toBe(true)
		expect(
			okVerdict(write({ bytes: fakePng(5000).subarray(0, 1792), mimeType: 'image/png' }))
				.integrityOk,
		).toBe(false)
		expect(
			okVerdict(write({ bytes: Buffer.alloc(10, 1), mimeType: 'video/mp4' })).integrityOk,
		).toBe(null)
	})

	it('reports shrinkOverridden only when allow_shrink let a blocked shrink through', () => {
		const blocked = {
			bytes: fakePng(1792),
			mimeType: 'image/png',
			previous: { sizeBytes: 81_920 },
		}
		expect(okVerdict(write({ ...blocked, allowShrink: true })).shrinkOverridden).toBe(true)
		// allow_shrink on a write the guard would not have blocked is not an override.
		expect(
			okVerdict(write({ ...blocked, previous: { sizeBytes: 2000 }, allowShrink: true }))
				.shrinkOverridden,
		).toBe(false)
		expect(okVerdict(write({ ...blocked, previous: { sizeBytes: 2000 } })).shrinkOverridden).toBe(
			false,
		)
		// With the guard off nothing is blocked, so nothing is overridden.
		expect(
			okVerdict(write({ ...blocked, allowShrink: true, guardDisabled: true })).shrinkOverridden,
		).toBe(false)
	})
})

describe('evaluateStreamedFileWrite', () => {
	const sha = 'a'.repeat(64)
	const base = {
		sizeBytes: 90_000,
		sha256: sha,
		mimeType: 'video/mp4',
		previous: { sizeBytes: 100_000 },
	}

	function refusal(input: Parameters<typeof evaluateStreamedFileWrite>[0]) {
		const verdict = evaluateStreamedFileWrite(input)
		if (verdict.ok) throw new Error('expected the write to be refused')
		return verdict.failure
	}

	it('accepts a write that matches what the caller expected', () => {
		expect(
			evaluateStreamedFileWrite({
				...base,
				expectedSizeBytes: 90_000,
				expectedSha256: sha.toUpperCase(),
			}),
		).toEqual({ ok: true, shrinkOverridden: false })
	})

	it('refuses a size mismatch with the same message as the in-memory guard', () => {
		const failure = refusal({ ...base, expectedSizeBytes: 90_001 })
		expect(failure).toMatchObject({ code: 'SIZE_MISMATCH', status: 422 })
		const bytes = Buffer.alloc(90_000, 1)
		const inMemory = failureOf(write({ bytes, expectedSizeBytes: 90_001 }))
		expect(failure.message).toBe(inMemory.message)
	})

	it('refuses a hash mismatch and names both hashes', () => {
		const failure = refusal({ ...base, expectedSha256: 'b'.repeat(64) })
		expect(failure).toMatchObject({ code: 'CHECKSUM_MISMATCH', status: 422 })
		expect(failure.details?.[0]).toMatchObject({ expected: 'b'.repeat(64), received: sha })
	})

	it('reports a size mismatch before a hash mismatch', () => {
		const failure = refusal({ ...base, expectedSizeBytes: 1, expectedSha256: 'b'.repeat(64) })
		expect(failure.code).toBe('SIZE_MISMATCH')
	})

	it('blocks a binary shrink of 50% and lets 49.9% through, like evaluateFileWrite', () => {
		expect(refusal({ ...base, sizeBytes: 50_000 }).code).toBe('FILE_SHRINK_BLOCKED')
		expect(evaluateStreamedFileWrite({ ...base, sizeBytes: 50_001 })).toEqual({
			ok: true,
			shrinkOverridden: false,
		})
	})

	it('holds a text file to the 90% line', () => {
		const text = { ...base, mimeType: 'text/csv' }
		expect(evaluateStreamedFileWrite({ ...text, sizeBytes: 11_000 })).toEqual({
			ok: true,
			shrinkOverridden: false,
		})
		expect(refusal({ ...text, sizeBytes: 10_000 }).code).toBe('FILE_SHRINK_BLOCKED')
	})

	it('never blocks a previous file under 4096 bytes', () => {
		expect(
			evaluateStreamedFileWrite({ ...base, sizeBytes: 10, previous: { sizeBytes: 4_095 } }),
		).toEqual({ ok: true, shrinkOverridden: false })
	})

	it('allow_shrink and the kill switch lift the shrink check but not the mismatch checks', () => {
		const shrink = { ...base, sizeBytes: 1_000 }
		expect(evaluateStreamedFileWrite({ ...shrink, allowShrink: true })).toEqual({
			ok: true,
			shrinkOverridden: true,
		})
		expect(evaluateStreamedFileWrite({ ...shrink, guardDisabled: true })).toEqual({
			ok: true,
			shrinkOverridden: false,
		})
		expect(
			refusal({ ...shrink, allowShrink: true, guardDisabled: true, expectedSizeBytes: 5 }).code,
		).toBe('SIZE_MISMATCH')
	})
})
