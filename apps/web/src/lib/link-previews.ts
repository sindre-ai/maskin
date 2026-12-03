// Link previews on a chat message: the entries the server saves for web addresses on a line of
// their own (message.metadata.link_previews), and what the web app draws from them. The server
// task owns the entries; this file only reads them. Nothing here fetches a page.

/** How long a card shows its skeleton before it settles on "No preview", counted from the message time. */
export const LINK_PREVIEW_WAIT_MS = 6000

/** Cards in one message. A fourth address on its own line is a chip. */
export const MAX_WEB_CARDS = 3

/** The longest address a chip shows, without its scheme. */
export const WEB_CHIP_MAX_LENGTH = 30

export interface LinkPreview {
	url: string
	/** `pending` is drawn as loading; `none` as a row with the domain; `removed` as a chip. */
	status: 'pending' | 'ready' | 'none' | 'removed'
	title?: string | null
	description?: string | null
	site_name?: string | null
	image_url?: string | null
	icon_url?: string | null
}

/** The entries a message carries, or none. Anything that is not an entry with an address is dropped. */
export function linkPreviewsOf(
	metadata: { link_previews?: unknown } | null | undefined,
): LinkPreview[] {
	const list = metadata?.link_previews
	if (!Array.isArray(list)) return []
	return list.filter(
		(entry): entry is LinkPreview =>
			typeof entry === 'object' &&
			entry !== null &&
			typeof (entry as LinkPreview).url === 'string' &&
			['pending', 'ready', 'none', 'removed'].includes((entry as LinkPreview).status),
	)
}

/** The entry saved for an address, if the message has one. */
export function previewFor(
	previews: readonly LinkPreview[] | undefined,
	address: string,
): LinkPreview | null {
	return previews?.find((p) => p.url === address) ?? null
}

/** The address without its scheme and a trailing slash, cut at 30 characters: the text of a chip. */
export function webChipText(address: string): string {
	const bare = address.replace(/^https?:\/\//i, '').replace(/\/$/, '')
	return bare.length > WEB_CHIP_MAX_LENGTH
		? `${bare.slice(0, WEB_CHIP_MAX_LENGTH).trimEnd()}…`
		: bare
}

/** The host of an address without a leading "www.", for the eyebrow of a card. */
export function domainOf(address: string): string {
	try {
		return new URL(address).host.replace(/^www\./i, '')
	} catch {
		return address
	}
}

/** What the card is called for assistive tech. */
export function webCardName(address: string, preview: LinkPreview | null): string {
	return preview?.title
		? `Open ${preview.title} on ${domainOf(address)}, opens in a new tab`
		: `Open ${address}, opens in a new tab`
}

/** What the chip is called for assistive tech. */
export function webChipName(address: string): string {
	return `${address}, opens in a new tab`
}

/** The state a card is drawn in. */
export type WebCardState = 'loading' | 'ready' | 'no-image' | 'none'

/**
 * The state of a card from its entry. A `pending` entry is loading until six seconds after the
 * message was sent, then none, so a read that never answers does not leave a skeleton behind.
 * `ready` with no title and no description is none, and with no picture is no-image.
 */
export function webCardState(
	preview: LinkPreview | null,
	sentAt: number | null,
	now: number,
): WebCardState {
	const waited = sentAt === null ? Number.POSITIVE_INFINITY : now - sentAt
	if (!preview) return 'none'
	if (preview.status === 'pending') return waited < LINK_PREVIEW_WAIT_MS ? 'loading' : 'none'
	if (preview.status !== 'ready' || (!preview.title && !preview.description)) return 'none'
	return preview.image_url ? 'ready' : 'no-image'
}

/** When a message was sent, in ms, or null when it has no time. */
export function sentAtOf(createdAt: string | null | undefined): number | null {
	if (!createdAt) return null
	const ms = Date.parse(createdAt)
	return Number.isNaN(ms) ? null : ms
}
