import type { FileDetail } from '@/lib/api'
import { isMarkdownFile } from '@maskin/shared'
import i18n from './i18n'
import { getUiLanguage } from './ui-language'

export function base64ToBytes(base64: string): Uint8Array {
	if (typeof atob === 'undefined') return new Uint8Array()
	try {
		const binary = atob(base64)
		const bytes = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
		return bytes
	} catch {
		return new Uint8Array()
	}
}

export function decodeBase64Utf8(base64: string): string {
	const bytes = base64ToBytes(base64)
	if (bytes.length === 0) return ''
	return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function readFileAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onload = () => {
			const result = reader.result
			if (typeof result !== 'string') {
				reject(new Error('Failed to read file'))
				return
			}
			const comma = result.indexOf(',')
			resolve(comma >= 0 ? result.slice(comma + 1) : result)
		}
		reader.onerror = () => reject(new Error('Failed to read file'))
		reader.readAsDataURL(file)
	})
}

// The decimal sign follows the language: 1,5 MB in Danish, 1.5 MB in English. The unit stays as is.
export function decimalForLanguage(text: string): string {
	return getUiLanguage() === 'da' ? text.replace('.', ',') : text
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${decimalForLanguage((bytes / 1024).toFixed(1))} KB`
	return `${decimalForLanguage((bytes / (1024 * 1024)).toFixed(1))} MB`
}

// Save the file's bytes to disk under its own name. Shared by the top-bar
// Download action and the iframe-blocked fallback tile so both paths build the
// blob the same way.
export function downloadFile(file: FileDetail): void {
	// Large files carry no bytes, only a storage URL that already names the file.
	if (file.downloadUrl) {
		const link = document.createElement('a')
		link.href = file.downloadUrl
		link.download = file.name
		document.body.appendChild(link)
		link.click()
		document.body.removeChild(link)
		return
	}
	const blob =
		file.encoding === 'utf8'
			? new Blob([file.content], { type: file.mimeType })
			: new Blob([base64ToBytes(file.content).buffer as ArrayBuffer], { type: file.mimeType })
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = file.name
	document.body.appendChild(a)
	a.click()
	document.body.removeChild(a)
	URL.revokeObjectURL(url)
}

/**
 * The text of a markdown file split into its title and the rest. The title is the first
 * non-empty line, and only when that line is a heading; a heading further down never becomes
 * the title. The heading line is left out of `body` so it is not drawn twice.
 */
export function splitHeadingTitle(text: string): { title: string | null; body: string } {
	const lines = text.split('\n')
	const first = lines.findIndex((line) => line.trim() !== '')
	if (first === -1) return { title: null, body: text }
	const match = /^\s{0,3}#{1,6}[ \t]+(.+?)[ \t]*$/.exec(lines[first] ?? '')
	if (!match) return { title: null, body: text }
	const title = (match[1] ?? '')
		.replace(/[ \t]+#+$/, '')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/[*_`]/g, '')
		.trim()
	if (!title) return { title: null, body: text }
	return { title, body: lines.slice(first + 1).join('\n') }
}

/** What kind of file this is, in one word for a person: Markdown, HTML, PDF, Image, or the extension. */
export function fileTypeLabel(file: { mimeType: string; name: string }): string {
	const mime = file.mimeType
	if (isMarkdownFile(file)) return 'Markdown'
	if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'HTML'
	if (mime === 'application/pdf') return 'PDF'
	if (mime.startsWith('image/')) return i18n.t('fileType.image', { ns: 'fileview' })
	const dot = file.name.lastIndexOf('.')
	return dot > 0 && dot < file.name.length - 1
		? file.name.slice(dot + 1).toUpperCase()
		: i18n.t('fileType.file', { ns: 'fileview' })
}
