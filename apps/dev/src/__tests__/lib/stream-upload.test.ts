import { describe, expect, it } from 'vitest'
import {
	DEFAULT_UPLOAD_MAX_FILE_BYTES,
	inferMimeType,
	uploadMaxFileBytes,
} from '../../lib/stream-upload'

describe('uploadMaxFileBytes', () => {
	it('defaults to 100 MB', () => {
		expect(uploadMaxFileBytes({})).toBe(100 * 1024 * 1024)
	})

	it('reads UPLOAD_MAX_FILE_BYTES', () => {
		expect(uploadMaxFileBytes({ UPLOAD_MAX_FILE_BYTES: '2048' })).toBe(2048)
	})

	it.each(['abc', '0', '-5', '1.5', ''])('falls back to the default for %j', (value) => {
		expect(uploadMaxFileBytes({ UPLOAD_MAX_FILE_BYTES: value })).toBe(DEFAULT_UPLOAD_MAX_FILE_BYTES)
	})
})

describe('inferMimeType', () => {
	it.each([
		['cut.mp4', 'video/mp4'],
		['Report.PDF', 'application/pdf'],
		['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
		['a.b.c.webm', 'video/webm'],
		['clip.mov', 'video/quicktime'],
	])('maps %s to %s', (name, mime) => {
		expect(inferMimeType(name)).toBe(mime)
	})

	it.each(['noextension', 'archive.rar', 'trailingdot.'])('returns undefined for %s', (name) => {
		expect(inferMimeType(name)).toBeUndefined()
	})
})
