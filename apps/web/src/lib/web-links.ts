/**
 * One saved page preview, as the server writes it on the message (`metadata.link_previews`). The
 * server task owns the shape; this is the same list read as the web draws it. Every field but
 * `url` and `status` may be missing, and a missing one is simply not drawn.
 */
export interface LinkPreview {
	url: string
	/** `ready`: draw the card. `none`: the page gave nothing usable. `removed`: the sender took it off. */
	status: 'ready' | 'none' | 'removed'
	title?: string | null
	description?: string | null
	site_name?: string | null
	image_url?: string | null
	icon_url?: string | null
}

/** Cards in one message that read a page; further web links are chips. */
export const MAX_WEB_CARDS = 3

/** How long a card waits for the server's preview before it settles on No preview. */
export const PREVIEW_WAIT_MS = 6000

const MAX_CHIP_ADDRESS = 30

/** The address as a chip reads it: no scheme, cut at 30 characters. The full address is the tooltip. */
export function webChipText(address: string): string {
	const bare = address.replace(/^https?:\/\//i, '').replace(/\/$/, '')
	return bare.length > MAX_CHIP_ADDRESS ? `${bare.slice(0, MAX_CHIP_ADDRESS).trimEnd()}…` : bare
}

/** The address of a card with no preview: no scheme, no trailing slash, nothing cut. */
export function webAddressText(address: string): string {
	return address.replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

// Two spellings of one address: a trailing slash and the case of the host do not make a new page.
function sameAddress(a: string, b: string): boolean {
	const key = (value: string) => {
		try {
			const url = new URL(value)
			return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/$/, '')}${url.search}${url.hash}`
		} catch {
			return value
		}
	}
	return key(a) === key(b)
}

/** The saved preview for an address, or undefined while the server has not written one. */
export function previewFor(
	previews: readonly LinkPreview[] | undefined,
	address: string,
): LinkPreview | undefined {
	return previews?.find((p) => sameAddress(p.url, address))
}

/**
 * Whether the words of a link are the address itself: an address typed or pasted into the
 * message, as against words the sender linked on purpose (those stay words, with no card).
 */
export function isBareAddress(text: string, href: string): boolean {
	return sameAddress(text.trim(), href) || webAddressText(text.trim()) === webAddressText(href)
}

/** Whether a preview can be drawn as a card: it is ready and has something to say beyond the address. */
export function isReadyPreview(preview: LinkPreview | undefined): preview is LinkPreview {
	return (
		preview?.status === 'ready' && Boolean(preview.title?.trim() || preview.description?.trim())
	)
}
