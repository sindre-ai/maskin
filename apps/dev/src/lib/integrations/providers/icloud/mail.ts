import { simpleParser } from 'mailparser'
import { ICloudError, type ImapClient } from './client'

/**
 * Read-only mail calls over IMAP. Every call opens the mailbox read-only (EXAMINE), so reading a
 * message never marks it read, and nothing here issues a command that stores, copies, moves,
 * appends or expunges. Search runs on Apple's side and is capped; nothing downloads a mailbox.
 */

export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 25
/** A message is read at most this far into its source. Longer ones come back flagged truncated. */
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024
/** The text returned for one message, in characters. */
export const MAX_BODY_CHARS = 20_000
const MAX_ATTACHMENTS = 50

export interface FolderInfo {
	path: string
	name: string
	special_use: string | null
}

export interface MessageSummary {
	uid: number
	date: string | null
	from: string[]
	to: string[]
	subject: string | null
	unread: boolean
}

export interface SearchInput {
	folder: string
	from?: string
	to?: string
	subject?: string
	text?: string
	since?: string
	before?: string
	unread?: boolean
	limit?: number
}

export interface SearchResult {
	folder: string
	items: MessageSummary[]
	/** True when more messages matched than the limit; narrow the search to see them. */
	has_more: boolean
}

export interface MessageDetail {
	uid: number
	folder: string
	date: string | null
	from: string[]
	to: string[]
	cc: string[]
	subject: string | null
	text: string
	text_truncated: boolean
	attachments: { filename: string; content_type: string; size: number }[]
	attachments_truncated: boolean
}

function formatAddress(a: { name?: string | undefined; address?: string | undefined }): string {
	if (a.name && a.address) return `${a.name} <${a.address}>`
	return a.address ?? a.name ?? ''
}

function formatAddresses(list: { name?: string; address?: string }[] | undefined): string[] {
	return (list ?? []).map(formatAddress).filter(Boolean)
}

function iso(value: Date | string | undefined | null): string | null {
	if (!value) return null
	const d = value instanceof Date ? value : new Date(value)
	return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** The folders of the mailbox: path (what the other tools take), name and the role Apple gives it. */
export async function listFolders(client: ImapClient): Promise<FolderInfo[]> {
	const boxes = await client.list()
	return boxes
		.filter((b) => !b.flags?.has('\\Noselect'))
		.map((b) => ({ path: b.path, name: b.name, special_use: b.specialUse ?? null }))
		.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true }))
}

function parseDay(value: string | undefined): Date | undefined {
	if (!value) return undefined
	const d = new Date(value)
	return Number.isNaN(d.getTime()) ? undefined : d
}

/**
 * Search one folder, newest first. The filters go to Apple's server as one search; only the
 * envelope (who, when, subject) of the newest matches comes back, never a body.
 */
export async function searchMessages(
	client: ImapClient,
	input: SearchInput,
): Promise<SearchResult> {
	const limit = Math.min(
		Math.max(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), 1),
		MAX_SEARCH_LIMIT,
	)
	const since = parseDay(input.since)
	const before = parseDay(input.before)
	const query = {
		...(input.from ? { from: input.from } : {}),
		...(input.to ? { to: input.to } : {}),
		...(input.subject ? { subject: input.subject } : {}),
		...(input.text ? { text: input.text } : {}),
		...(since ? { since } : {}),
		...(before ? { before } : {}),
		...(input.unread ? { seen: false } : {}),
	}
	const lock = await openFolder(client, input.folder)
	try {
		const found = await client.search(Object.keys(query).length ? query : { all: true }, {
			uid: true,
		})
		const uids = (found || []).slice().sort((a, b) => b - a)
		const newest = uids.slice(0, limit)
		const items: MessageSummary[] = []
		if (newest.length > 0) {
			for await (const msg of client.fetch(
				newest,
				{ uid: true, envelope: true, flags: true },
				{ uid: true },
			)) {
				items.push({
					uid: msg.uid,
					date: iso(msg.envelope?.date),
					from: formatAddresses(msg.envelope?.from),
					to: formatAddresses(msg.envelope?.to),
					subject: msg.envelope?.subject ?? null,
					unread: !msg.flags?.has('\\Seen'),
				})
			}
			items.sort((a, b) => b.uid - a.uid)
		}
		return { folder: input.folder, items, has_more: uids.length > newest.length }
	} finally {
		lock.release()
	}
}

/** Read one message by its uid in a folder: header fields, the text and the attachment names. */
export async function readMessage(
	client: ImapClient,
	folder: string,
	uid: number,
): Promise<MessageDetail> {
	const lock = await openFolder(client, folder)
	try {
		const msg = await client.fetchOne(
			String(uid),
			{ uid: true, size: true, source: { maxLength: MAX_SOURCE_BYTES } },
			{ uid: true },
		)
		if (!msg || !msg.source) {
			throw new ICloudError('NOT_FOUND', 'There is no message with that id in that folder.')
		}
		const parsed = await simpleParser(msg.source)
		const body = (parsed.text ?? htmlToText(parsed.html || '')).trim()
		const attachments = parsed.attachments.slice(0, MAX_ATTACHMENTS).map((a) => ({
			filename: a.filename ?? '(no name)',
			content_type: a.contentType,
			size: a.size,
		}))
		return {
			uid,
			folder,
			date: iso(parsed.date),
			from: formatAddresses(parsed.from?.value),
			to: formatAddresses(toList(parsed.to)),
			cc: formatAddresses(toList(parsed.cc)),
			subject: parsed.subject ?? null,
			text: body.slice(0, MAX_BODY_CHARS),
			text_truncated: body.length > MAX_BODY_CHARS || (msg.size ?? 0) > MAX_SOURCE_BYTES,
			attachments,
			attachments_truncated: parsed.attachments.length > MAX_ATTACHMENTS,
		}
	} finally {
		lock.release()
	}
}

type AddressField =
	| { value: { name?: string; address?: string }[] }
	| { value: never }[]
	| undefined

function toList(field: unknown): { name?: string; address?: string }[] {
	const f = field as AddressField
	if (!f) return []
	const parts = Array.isArray(f) ? f : [f]
	return parts.flatMap((p) => p.value ?? [])
}

/** A plain-text view of an HTML-only message. Tags and scripts are dropped; nothing is rendered. */
export function htmlToText(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/[ \t]+/g, ' ')
		.replace(/\n\s*\n+/g, '\n\n')
}

async function openFolder(client: ImapClient, folder: string) {
	try {
		return await client.getMailboxLock(folder, { readOnly: true })
	} catch (err) {
		const e = err as { mailboxMissing?: boolean; serverResponseCode?: string } | null
		if (e?.mailboxMissing || e?.serverResponseCode === 'NONEXISTENT') {
			throw new ICloudError(
				'NOT_FOUND',
				'There is no folder with that name. List the folders first.',
			)
		}
		throw err
	}
}
