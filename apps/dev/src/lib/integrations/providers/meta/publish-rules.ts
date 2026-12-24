/**
 * The rules our own guard enforces before anything is sent to Meta (tech spec, Guards). Pure, so
 * the tools and their tests share them. A refusal here is counted as refused_by_guard and Meta is
 * never asked.
 *
 * What we can check from the file row: its type and size. What we cannot: how long a video runs.
 * That is left to Meta, whose answer is passed on in plain words.
 */
export const INSTAGRAM_CAPTION_MAX = 2200
export const INSTAGRAM_CAROUSEL_MAX = 20
export const INSTAGRAM_REEL_MAX_BYTES = 300 * 1024 * 1024
export const INSTAGRAM_POSTS_PER_DAY = 100
export const PAGE_POST_MAX = 63_206

export interface PostFile {
	id: string
	name: string
	mimeType: string
	sizeBytes: number
}

export type InstagramFormat = 'photo' | 'carousel' | 'reel'
export type PageFormat = 'post' | 'photo' | 'video' | 'reel'

export type RuleResult = { ok: true } | { ok: false; code: string; message: string }
const fail = (code: string, message: string): RuleResult => ({ ok: false, code, message })

const isJpeg = (f: PostFile) => f.mimeType === 'image/jpeg'
const isVideo = (f: PostFile) => f.mimeType === 'video/mp4' || f.mimeType === 'video/quicktime'
const isImage = (f: PostFile) => f.mimeType.startsWith('image/')

const describe = (f: PostFile) => `"${f.name}" (${f.mimeType})`

/** Instagram: images must be JPEG, a carousel holds 2 to 20, a reel is one video up to 300 MB. */
export function checkInstagramPost(
	format: InstagramFormat,
	caption: string,
	files: PostFile[],
): RuleResult {
	if (caption.length > INSTAGRAM_CAPTION_MAX) {
		return fail(
			'CAPTION_TOO_LONG',
			`The caption is ${caption.length - INSTAGRAM_CAPTION_MAX} characters over Instagram's ${INSTAGRAM_CAPTION_MAX} limit.`,
		)
	}
	if (format === 'photo') {
		if (files.length !== 1) {
			return fail(
				'WRONG_MEDIA_COUNT',
				`A photo post needs exactly one picture, the draft has ${files.length}.`,
			)
		}
		const [file] = files as [PostFile]
		if (!isJpeg(file)) {
			return fail(
				'NOT_JPEG',
				`Instagram only takes JPEG pictures. ${describe(file)} is not one. Convert it and attach the JPEG.`,
			)
		}
	} else if (format === 'carousel') {
		if (files.length < 2 || files.length > INSTAGRAM_CAROUSEL_MAX) {
			return fail(
				'WRONG_MEDIA_COUNT',
				`A carousel holds 2 to ${INSTAGRAM_CAROUSEL_MAX} items, the draft has ${files.length}.`,
			)
		}
		for (const file of files) {
			if (!isJpeg(file) && !isVideo(file)) {
				return fail(
					'BAD_MEDIA_TYPE',
					`A carousel takes JPEG pictures and MP4 or MOV videos. ${describe(file)} is neither.`,
				)
			}
		}
	} else {
		if (files.length !== 1) {
			return fail(
				'WRONG_MEDIA_COUNT',
				`A reel needs exactly one video, the draft has ${files.length}.`,
			)
		}
		const [file] = files as [PostFile]
		if (!isVideo(file))
			return fail('NOT_VIDEO', `A reel needs an MP4 or MOV video. ${describe(file)} is not one.`)
		if (file.sizeBytes > INSTAGRAM_REEL_MAX_BYTES) {
			return fail(
				'VIDEO_TOO_BIG',
				`The video is over Instagram's 300 MB limit for reels (${Math.ceil(file.sizeBytes / 1024 / 1024)} MB).`,
			)
		}
	}
	return { ok: true }
}

/** The Page: a post is text only, a photo one picture, a video or a reel one video. */
export function checkPagePost(format: PageFormat, text: string, files: PostFile[]): RuleResult {
	if (text.length > PAGE_POST_MAX) {
		return fail(
			'TEXT_TOO_LONG',
			`The text is ${text.length - PAGE_POST_MAX} characters over the ${PAGE_POST_MAX} limit.`,
		)
	}
	if (format === 'post') {
		if (!text.trim()) return fail('EMPTY_POST', 'A text post needs text.')
		if (files.length > 0) {
			return fail(
				'WRONG_MEDIA_COUNT',
				'A text post carries no files. Use format photo, video or reel for a post with media.',
			)
		}
		return { ok: true }
	}
	if (files.length !== 1) {
		return fail(
			'WRONG_MEDIA_COUNT',
			`This format needs exactly one file, the draft has ${files.length}.`,
		)
	}
	const [file] = files as [PostFile]
	if (format === 'photo' && !isImage(file)) {
		return fail('NOT_IMAGE', `A photo post needs a picture. ${describe(file)} is not one.`)
	}
	if ((format === 'video' || format === 'reel') && !isVideo(file)) {
		return fail('NOT_VIDEO', `A ${format} needs an MP4 or MOV video. ${describe(file)} is not one.`)
	}
	return { ok: true }
}

/** Meta must be able to fetch the file: a public https address, never a private one. */
export function isFetchableByMeta(url: string): boolean {
	try {
		const u = new URL(url)
		if (u.protocol !== 'https:') return false
		const host = u.hostname.toLowerCase()
		if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false
		if (!host.includes('.') && !host.includes(':')) return false
		if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false
		return true
	} catch {
		return false
	}
}
