import { api } from '@/lib/api'
import {
	downloadFile,
	fileTypeLabel,
	formatSize,
	readFileAsBase64,
	splitHeadingTitle,
} from '@/lib/file-utils'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

describe('formatSize', () => {
	it('formats bytes under 1 KB', () => {
		expect(formatSize(0)).toBe('0 B')
		expect(formatSize(512)).toBe('512 B')
		expect(formatSize(1023)).toBe('1023 B')
	})

	it('formats kilobytes', () => {
		expect(formatSize(1024)).toBe('1.0 KB')
		expect(formatSize(1536)).toBe('1.5 KB')
	})

	it('formats megabytes', () => {
		expect(formatSize(1024 * 1024)).toBe('1.0 MB')
		expect(formatSize(5 * 1024 * 1024 + 512 * 1024)).toBe('5.5 MB')
	})
})

describe('readFileAsBase64', () => {
	it('strips the data URI prefix and returns only the base64 payload', async () => {
		const file = new File(['hello world'], 'greeting.txt', { type: 'text/plain' })
		const base64 = await readFileAsBase64(file)
		// "hello world" → aGVsbG8gd29ybGQ=
		expect(base64).toBe('aGVsbG8gd29ybGQ=')
		expect(base64).not.toContain(',')
		expect(base64).not.toContain('data:')
	})
})

describe('splitHeadingTitle', () => {
	it('takes the first line as the title when it is a heading, and drops it from the body', () => {
		expect(splitHeadingTitle('# Weekly sync\n\nBody text')).toEqual({
			title: 'Weekly sync',
			body: '\nBody text',
		})
	})

	it('skips blank lines before the heading and accepts any heading level', () => {
		expect(splitHeadingTitle('\n\n## Notes\nText').title).toBe('Notes')
	})

	it('cleans closing hashes, emphasis, code ticks and link syntax out of the title', () => {
		expect(splitHeadingTitle('# **Plan** for [the bet](https://x.test) `v2` #').title).toBe(
			'Plan for the bet v2',
		)
	})

	it('has no title when the first non-empty line is not a heading', () => {
		const text = 'Intro first\n\n# Later heading'
		expect(splitHeadingTitle(text)).toEqual({ title: null, body: text })
	})

	it('has no title for an empty file, a bare hash or a hash with no space', () => {
		expect(splitHeadingTitle('').title).toBeNull()
		expect(splitHeadingTitle('#\ntext').title).toBeNull()
		expect(splitHeadingTitle('#hashtag\ntext').title).toBeNull()
	})
})

describe('fileTypeLabel', () => {
	it('names the common types in one word', () => {
		expect(fileTypeLabel({ name: 'a.md', mimeType: 'text/markdown' })).toBe('Markdown')
		expect(fileTypeLabel({ name: 'a.html', mimeType: 'text/html' })).toBe('HTML')
		expect(fileTypeLabel({ name: 'a.pdf', mimeType: 'application/pdf' })).toBe('PDF')
		expect(fileTypeLabel({ name: 'a.png', mimeType: 'image/png' })).toBe('Image')
	})

	it('falls back to the upper-case extension, then to File', () => {
		expect(fileTypeLabel({ name: 'data.csv', mimeType: 'text/csv' })).toBe('CSV')
		expect(fileTypeLabel({ name: 'README', mimeType: 'application/octet-stream' })).toBe('File')
	})
})

describe('downloadFile', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	it('saves the bytes of the raw route under the file name', async () => {
		const file = { id: 'file-9', name: 'cut.mp4', workspaceId: 'ws-1', mimeType: 'video/mp4' }
		const raw = vi.spyOn(api.files, 'raw').mockResolvedValue(new ArrayBuffer(3))
		const createUrl = vi.fn(() => 'blob:saved')
		const revokeUrl = vi.fn()
		vi.stubGlobal('URL', { ...URL, createObjectURL: createUrl, revokeObjectURL: revokeUrl })
		const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

		await downloadFile(file)

		expect(raw).toHaveBeenCalledWith('ws-1', 'file-9')
		expect(createUrl).toHaveBeenCalledTimes(1)
		expect(click).toHaveBeenCalledTimes(1)
	})

	it('tells the person when the download fails', async () => {
		const file = { id: 'file-9', name: 'cut.mp4', workspaceId: 'ws-1', mimeType: 'video/mp4' }
		vi.spyOn(api.files, 'raw').mockRejectedValue(new Error('403'))

		await downloadFile(file)

		expect(toast.error).toHaveBeenCalledWith('Download failed')
	})
})
