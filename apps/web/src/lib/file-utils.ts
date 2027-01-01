import { type FileDetail, api } from '@/lib/api'
import { isMarkdownFile } from '@maskin/shared'
import { toast } from 'sonner'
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

export function bytesToBase64(bytes: Uint8Array): string {
	// Chunked so a file of tens of megabytes does not overflow the argument limit.
	const chunk = 0x8000
	let binary = ''
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
	}
	return btoa(binary)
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

// Save the file's bytes to disk under its own name, from the raw download route, so a file of
// any size downloads the same way and the viewer never has to hold the content to offer it.
// Shared by the top-bar Download action, the iframe-blocked fallback tile and the chat tiles.
export async function downloadFile(
	file: Pick<FileDetail, 'id' | 'name' | 'workspaceId' | 'mimeType'>,
): Promise<void> {
	try {
		const bytes = await api.files.raw(file.workspaceId, file.id)
		const blob = new Blob([bytes], { type: file.mimeType })
		const url = URL.createObjectURL(blob)
		const a = document.createElement('a')
		a.href = url
		a.download = file.name
		document.body.appendChild(a)
		a.click()
		document.body.removeChild(a)
		// The browser reads the blob URL as the click starts the save, so revoke on a delay.
		window.setTimeout(() => URL.revokeObjectURL(url), 1000)
	} catch {
		toast.error(i18n.t('leftovers:mergechat.downloadFailed'))
	}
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
