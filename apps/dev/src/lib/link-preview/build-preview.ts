import type { MessageLinkPreview } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { type GuardedGetDeps, PAGE_MAX_BYTES, guardedGet } from './guarded-get'
import { copyPreviewImage } from './image-store'
import { parsePage } from './parse-page'

/** A preview with nothing to show: the page could not be read, or had nothing worth a card. */
export function noPreview(url: string): MessageLinkPreview {
	return {
		url,
		status: 'none',
		title: null,
		description: null,
		site_name: null,
		image_url: null,
		icon_url: null,
	}
}

/**
 * Reads one address and builds what is saved for it. Never throws and never returns an error: a
 * refused, blocked, slow, login-gated or empty page is a 'none' preview. The picture and the icon
 * are copied to our storage; if either cannot be, that field is null and the card draws without it.
 */
export async function buildPreview(
	storage: StorageProvider,
	address: string,
	deps: GuardedGetDeps = {},
): Promise<MessageLinkPreview> {
	try {
		const page = await guardedGet(
			address,
			{
				accept: ['text/html', 'application/xhtml+xml'],
				maxBytes: PAGE_MAX_BYTES,
				overLimit: 'truncate',
			},
			deps,
		)
		if (!page.ok) return noPreview(address)
		const facts = parsePage(page.body.toString('utf8'), page.finalUrl)
		if (!facts || (!facts.title && !facts.description)) return noPreview(address)
		const [imageUrl, iconUrl] = await Promise.all([
			facts.imageUrl ? copyPreviewImage(storage, facts.imageUrl, deps) : null,
			facts.iconUrl ? copyPreviewImage(storage, facts.iconUrl, deps) : null,
		])
		return {
			url: address,
			status: 'ready',
			title: facts.title,
			description: facts.description,
			site_name: facts.siteName,
			image_url: imageUrl,
			icon_url: iconUrl,
		}
	} catch {
		return noPreview(address)
	}
}
