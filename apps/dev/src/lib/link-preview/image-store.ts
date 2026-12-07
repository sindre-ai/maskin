import { randomUUID } from 'node:crypto'
import type { StorageProvider } from '@maskin/storage'
import { type GuardedGetDeps, IMAGE_MAX_BYTES, guardedGet } from './guarded-get'

/** Where our copy of a page's picture or a site's icon is read from. The token is the whole address. */
export const LINK_PREVIEW_IMAGE_PATH = '/api/link-previews'
export const linkPreviewImageKey = (token: string) => `link-previews/${token}`

export type PreviewImageType =
	| 'image/png'
	| 'image/jpeg'
	| 'image/gif'
	| 'image/webp'
	| 'image/x-icon'

/**
 * What the bytes really are, from the bytes and not from what the site said. Pictures only: SVG
 * (which can carry script) and anything else is null.
 */
export function sniffPreviewImage(bytes: Uint8Array): PreviewImageType | null {
	const at = (i: number) => bytes[i]
	if (bytes.length > 8 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
		return 'image/png'
	}
	if (bytes.length > 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg'
	if (bytes.length > 6 && at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) {
		return 'image/gif'
	}
	if (
		bytes.length > 12 &&
		at(0) === 0x52 &&
		at(1) === 0x49 &&
		at(2) === 0x46 &&
		at(3) === 0x46 &&
		at(8) === 0x57 &&
		at(9) === 0x45 &&
		at(10) === 0x42 &&
		at(11) === 0x50
	) {
		return 'image/webp'
	}
	if (bytes.length > 6 && at(0) === 0 && at(1) === 0 && at(2) === 1 && at(3) === 0) {
		return 'image/x-icon'
	}
	return null
}

const ACCEPTED_IMAGE_TYPES = [
	'image/png',
	'image/jpeg',
	'image/gif',
	'image/webp',
	'image/x-icon',
	'image/vnd.microsoft.icon',
] as const

/**
 * Reads a picture once (same guards as a page, 2 MB at most) and keeps our own copy. Returns the
 * path of the copy, or null for anything that is not a picture we accept. Never throws.
 */
export async function copyPreviewImage(
	storage: StorageProvider,
	address: string,
	deps: GuardedGetDeps = {},
): Promise<string | null> {
	const got = await guardedGet(
		address,
		{ accept: ACCEPTED_IMAGE_TYPES, maxBytes: IMAGE_MAX_BYTES, overLimit: 'refuse' },
		deps,
	)
	if (!got.ok || !sniffPreviewImage(got.body)) return null
	const token = randomUUID()
	try {
		await storage.put(linkPreviewImageKey(token), got.body)
	} catch {
		return null
	}
	return `${LINK_PREVIEW_IMAGE_PATH}/${token}`
}
