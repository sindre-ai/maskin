/**
 * Reads one Digital Post memo (the XML a receiver system pulls) into a plain Letter.
 *
 * Proven against the shape in the receiver probe and the local mock only. No real Digital Post
 * letter has been parsed yet, so element names and the namespace prefix are unconfirmed.
 */

export interface LetterFile {
	/** Safe file name, unique inside the letter. */
	name: string
	mime: string
	bytes: Buffer
}

export interface Letter {
	/** The memo id Digital Post lists it under. Also the message UUID. */
	id: string
	label: string
	senderLabel: string
	senderId: string
	/** createdDateTime from the memo, or '' when it has none. */
	created: string
	/** The memo exactly as received, kept as the record of what arrived. */
	xml: string
	files: LetterFile[]
}

/** Ids end up in URL paths and file names, so only plain id characters pass. */
const MEMO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function isValidMemoId(id: unknown): id is string {
	return typeof id === 'string' && MEMO_ID.test(id)
}

export class MemoParseError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'MemoParseError'
	}
}

const NS = '(?:[\\w-]+:)?'

function tag(xml: string, name: string): string {
	const m = xml.match(new RegExp(`<${NS}${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${NS}${name}>`))
	return m?.[1] ? m[1].trim() : ''
}

function unescapeXml(s: string): string {
	return s
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&')
}

function safeName(s: string): string {
	const cleaned = s.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '')
	return cleaned.slice(0, 80) || 'file'
}

function uniqueName(name: string, taken: Set<string>): string {
	if (!taken.has(name)) return name
	const dot = name.lastIndexOf('.')
	const stem = dot > 0 ? name.slice(0, dot) : name
	const ext = dot > 0 ? name.slice(dot) : ''
	for (let n = 2; ; n++) {
		const candidate = `${stem}_${n}${ext}`
		if (!taken.has(candidate)) return candidate
	}
}

/** Throws MemoParseError when the XML has no header or no readable attachment content. */
export function parseMemo(id: string, xml: string): Letter {
	if (!isValidMemoId(id)) throw new MemoParseError('Memo id has characters that are not allowed')
	const header = xml.match(
		new RegExp(`<${NS}MessageHeader[\\s>][\\s\\S]*?</${NS}MessageHeader>`),
	)?.[0]
	if (!header) throw new MemoParseError('Memo has no MessageHeader')
	const sender = header.match(new RegExp(`<${NS}Sender[\\s>][\\s\\S]*?</${NS}Sender>`))?.[0] ?? ''

	const taken = new Set<string>()
	const files: LetterFile[] = []
	for (const m of xml.matchAll(new RegExp(`<${NS}File[\\s>]([\\s\\S]*?)</${NS}File>`, 'g'))) {
		const body = m[1] ?? ''
		const b64 = tag(body, 'content').replace(/\s+/g, '')
		if (!b64) throw new MemoParseError('A file in the memo has no content')
		if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
			throw new MemoParseError('A file in the memo is not valid base64')
		}
		const name = uniqueName(safeName(unescapeXml(tag(body, 'filename'))), taken)
		taken.add(name)
		files.push({
			name,
			mime: unescapeXml(tag(body, 'encodingFormat')) || 'application/octet-stream',
			bytes: Buffer.from(b64, 'base64'),
		})
	}

	return {
		id,
		label: unescapeXml(tag(header, 'label').split('\n')[0] ?? ''),
		senderLabel: unescapeXml(tag(sender, 'label')),
		senderId: tag(sender, 'senderID'),
		created: tag(xml, 'createdDateTime'),
		xml,
		files,
	}
}
