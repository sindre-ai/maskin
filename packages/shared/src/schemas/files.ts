import { z } from 'zod'

export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB

// Video gets a higher cap than other files. Uploads are still a single base64
// JSON request held in memory (no streaming), so this stays well short of what
// storage could hold: 50 MB of video is ~67 MB on the wire.
export const MAX_VIDEO_FILE_SIZE_BYTES = 50 * 1024 * 1024 // 50 MB

// Above this size a file is read back as a download URL instead of inline
// content, and cannot be edited through the API. This is a read-side threshold
// only: any file the JSON route's per-type cap (`maxFileSizeBytesFor`) refuses is
// uploaded straight to storage in parts (presigned URLs), whatever its type, and
// a file of 10 to 50 MB uploaded that way is still read back inline.
export const MAX_INLINE_FILE_SIZE_BYTES = MAX_VIDEO_FILE_SIZE_BYTES

// Ceiling for the direct upload path. Raising it later is a one-line change here:
// storage allows 5 TiB per object and part sizes scale with the file (see
// `planFileUploadParts`), and `files.size_bytes` is a bigint.
export const MAX_LARGE_FILE_SIZE_BYTES = 5 * 1024 * 1024 * 1024 // 5 GiB

const MIN_UPLOAD_PART_BYTES = 16 * 1024 * 1024 // 16 MiB; S3's own minimum is 5 MiB
const MAX_UPLOAD_PARTS = 10_000 // S3's limit

/** How a file of `sizeBytes` is cut into parts for a multipart upload. */
export function planFileUploadParts(sizeBytes: number): { partSize: number; partCount: number } {
	const MiB = 1024 * 1024
	const needed = Math.ceil(sizeBytes / MAX_UPLOAD_PARTS / MiB) * MiB
	const partSize = Math.max(MIN_UPLOAD_PART_BYTES, needed)
	return { partSize, partCount: Math.max(1, Math.ceil(sizeBytes / partSize)) }
}

export function isVideoMimeType(mime: string): boolean {
	return mime.toLowerCase().startsWith('video/')
}

/** Upload cap for a file of this MIME type. Unknown type falls back to the general cap. */
export function maxFileSizeBytesFor(mime: string | undefined): number {
	return mime && isVideoMimeType(mime) ? MAX_VIDEO_FILE_SIZE_BYTES : MAX_FILE_SIZE_BYTES
}

export const mimeTypeSchema = z
	.string()
	.min(3)
	.max(255)
	.regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i, 'Invalid MIME type format')

// What a file is for. `briefing` is the only kind today: an HTML page the Chief of
// Staff (or a loop) writes to be read in For you.
export const fileKindSchema = z.enum(['briefing'])
export type FileKind = z.infer<typeof fileKindSchema>

// Free-form labels on a file, such as "b-roll" or "clip_type:b_roll" (a colon marks a
// structured tag). Trimmed and lowercased on every write so "B-roll" and "b-roll" are one
// tag; repeats within one list collapse to one.
export const MAX_TAGS_PER_FILE = 20
export const MAX_TAG_LENGTH = 60

// No commas: the list filter takes tags as a comma-separated string, so a tag with a comma in
// it could be stored but never searched for.
export const fileTagSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(1)
	.max(MAX_TAG_LENGTH)
	.refine((tag) => !tag.includes(','), 'A tag cannot contain a comma')

export const fileTagsSchema = z
	.array(fileTagSchema)
	.max(MAX_TAGS_PER_FILE)
	.transform((tags) => [...new Set(tags)])

/**
 * Reads the `tags` filter of the files list: comma-separated, each tag trimmed and
 * lowercased like on write, blanks and repeats dropped, at most MAX_TAGS_PER_FILE kept.
 */
export function parseFileTagFilter(raw: string | undefined): string[] {
	if (!raw) return []
	const tags = raw
		.split(',')
		.map((tag) => tag.trim().toLowerCase())
		.filter((tag) => tag.length > 0)
	return [...new Set(tags)].slice(0, MAX_TAGS_PER_FILE)
}

// "all": the file has every listed tag. "any": the file has at least one of them.
export const fileTagMatchSchema = z.enum(['all', 'any'])
export type FileTagMatch = z.infer<typeof fileTagMatchSchema>

export const fileNameSchema = z.string().trim().min(1).max(255)

export const fileEncodingSchema = z.enum(['base64', 'utf8'])
export type FileEncoding = z.infer<typeof fileEncodingSchema>

const base64Re = /^[A-Za-z0-9+/]*={0,2}$/

function decodedByteLength(b64: string): number {
	if (b64.length === 0) return 0
	const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
	return (b64.length * 3) / 4 - padding
}

function utf8ByteLength(s: string): number {
	// Node and browsers diverge on `Buffer`, so count via TextEncoder which is
	// available in both runtimes that import this shared schema.
	return new TextEncoder().encode(s).byteLength
}

function validateContent(
	content: string,
	encoding: FileEncoding,
	ctx: z.RefinementCtx,
	maxBytes: number,
	path: (string | number)[] = ['content'],
) {
	if (encoding === 'base64') {
		if (content.length % 4 !== 0 || !base64Re.test(content)) {
			const lengthNote = content.length % 4 === 0 ? 'a multiple of 4' : 'not a multiple of 4'
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `Content must be base64-encoded (received ${content.length} characters; length is ${lengthNote})`,
				path,
			})
			return
		}
		if (decodedByteLength(content) > maxBytes) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `Content exceeds ${maxBytes} bytes`,
				path,
			})
		}
		return
	}
	if (utf8ByteLength(content) > maxBytes) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `Content exceeds ${maxBytes} bytes`,
			path,
		})
	}
}

// MIME types whose stored bytes round-trip as UTF-8 text. Mirrors the frontend's
// `isPlainText` set in apps/web/src/lib/file-utils.ts.
const TEXT_MIME_EXACT = new Set([
	'application/json',
	'application/xml',
	'application/xhtml+xml',
	'application/javascript',
	'application/ecmascript',
	'application/yaml',
	'application/x-yaml',
	'text/ecmascript',
])

export function isTextMimeType(mime: string): boolean {
	return mime.startsWith('text/') || TEXT_MIME_EXACT.has(mime)
}

// Max comment length — kept in sync with sanitizeAnnotations in apps/web.
export const MAX_ANNOTATION_COMMENT_LENGTH = 500
// Cap the number of pins per file so the jsonb blob stays bounded.
export const MAX_ANNOTATIONS_PER_FILE = 200

// A single pinned review comment on a file. `pinNumber` and `position` are the
// UI's pin badge + drop location; they're optional so non-UI writers (or older
// rows) can omit them and let the viewer backfill from `bounds`.
export const fileAnnotationSchema = z.object({
	id: z.string().max(100),
	pinNumber: z.number().int().positive().optional(),
	selector: z.string().max(1000).default(''),
	bounds: z.object({
		x: z.number(),
		y: z.number(),
		w: z.number(),
		h: z.number(),
	}),
	comment: z.string().max(MAX_ANNOTATION_COMMENT_LENGTH),
	position: z.object({ x: z.number(), y: z.number() }).optional(),
})

export type FileAnnotation = z.infer<typeof fileAnnotationSchema>

export const fileAnnotationsSchema = z.array(fileAnnotationSchema).max(MAX_ANNOTATIONS_PER_FILE)

// sha256 of the stored bytes, lowercase hex. The server computes it; clients
// only echo it back as if_match.
export const contentHashSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a sha256 hex digest')

// Optional checks on a content write, so a short or altered write is caught instead of stored.
// expected_size_bytes is the decoded size; expected_sha256 is the hash of the decoded bytes.
const expectedSizeBytesSchema = z.number().int().nonnegative().optional()

export const createFileSchema = z
	.object({
		name: fileNameSchema,
		description: z.string().max(1000).nullable().optional(),
		kind: fileKindSchema.nullable().optional(),
		tags: fileTagsSchema.optional(),
		mime_type: mimeTypeSchema,
		content: z.string(),
		encoding: fileEncodingSchema.default('utf8'),
		expected_size_bytes: expectedSizeBytesSchema,
		expected_sha256: contentHashSchema.optional(),
		/** A chat to link the file to. Left out, a session links the file to the chat it runs in. */
		conversation_id: z.string().uuid().optional(),
		/** A work item to attach the file to. */
		object_id: z.string().uuid().optional(),
	})
	.superRefine((data, ctx) =>
		validateContent(data.content, data.encoding, ctx, maxFileSizeBytesFor(data.mime_type)),
	)

export type CreateFileInput = z.infer<typeof createFileSchema>

// -- Raw upload: POST /files/upload ------------------------------------------
// The request body is the file's bytes (curl --data-binary @file); everything else is in the query.
export const rawFileUploadQuerySchema = z.object({
	name: fileNameSchema,
	// Left out, inferred from the extension of `name`. The request's Content-Type is never used.
	mime_type: mimeTypeSchema.optional(),
	description: z.string().max(1000).optional(),
	// When given, a body with a different size or hash is refused and nothing is kept.
	expected_size_bytes: z.coerce.number().int().nonnegative().optional(),
	expected_sha256: z
		.string()
		.regex(/^[0-9a-fA-F]{64}$/, 'Expected a sha256 hex digest')
		.transform((hash) => hash.toLowerCase())
		.optional(),
})

export type RawFileUploadQuery = z.infer<typeof rawFileUploadQuerySchema>

// -- Raw replace: PUT /files/:id/upload --------------------------------------
// Same shape as the create query, but the file already has a name and a type, so both are optional.
// allow_shrink lifts the overwrite guard for a replace that is meant to make the file much smaller.
export const rawFileReplaceQuerySchema = rawFileUploadQuerySchema.extend({
	name: fileNameSchema.optional(),
	allow_shrink: z
		.enum(['true', 'false'])
		.transform((value) => value === 'true')
		.optional(),
})

export type RawFileReplaceQuery = z.infer<typeof rawFileReplaceQuerySchema>

export const rawFileUploadResponseSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	mimeType: z.string(),
	sizeBytes: z.number().int().nonnegative(),
	sha256: contentHashSchema,
	url: z.string().url(),
	warnings: z.array(z.string()),
})

export type RawFileUploadResponse = z.infer<typeof rawFileUploadResponseSchema>

// -- Partial edits ------------------------------------------------------------
// A text file is changed by naming the exact text to replace, instead of
// re-sending the whole file. Each edit applies to the result of the one before.
export const MAX_FILE_EDITS = 50
export const MAX_FILE_EDIT_TEXT_CHARS = 200_000
export const MAX_FILE_EDITS_TOTAL_CHARS = 1_000_000

export const fileEditSchema = z.object({
	old: z
		.string()
		.min(1)
		.max(MAX_FILE_EDIT_TEXT_CHARS)
		.describe('Exact text to replace. Must occur exactly once unless replace_all is true.'),
	new: z.string().max(MAX_FILE_EDIT_TEXT_CHARS).describe('Replacement text. May be empty.'),
	replace_all: z
		.boolean()
		.optional()
		.describe('Replace every occurrence of old. Default false: old must match exactly once.'),
})

export type FileEdit = z.infer<typeof fileEditSchema>

export const fileEditsSchema = z
	.array(fileEditSchema)
	.min(1)
	.max(MAX_FILE_EDITS)
	.refine(
		(edits) =>
			edits.reduce((n, e) => n + e.old.length + e.new.length, 0) <= MAX_FILE_EDITS_TOTAL_CHARS,
		`Edits are too large in total (max ${MAX_FILE_EDITS_TOTAL_CHARS} characters of old and new text)`,
	)

export const updateFileSchema = z
	.object({
		name: fileNameSchema.optional(),
		description: z.string().max(1000).nullable().optional(),
		kind: fileKindSchema.nullable().optional(),
		// Replaces the whole tag list; [] clears it. Omit to leave the tags as they are.
		tags: fileTagsSchema.optional(),
		mime_type: mimeTypeSchema.optional(),
		content: z.string().optional(),
		encoding: fileEncodingSchema.optional(),
		// Partial edit of a text file; mutually exclusive with `content`.
		edits: fileEditsSchema.optional(),
		annotations: fileAnnotationsSchema.optional(),
		// Optional version check: the content hash the caller last read. A
		// mismatch with the stored hash is refused with 409 and nothing is
		// written. Omitted = last write wins (MCP update_file, scripts).
		if_match: contentHashSchema.optional(),
		// Checks on a `content` write; ignored when no content is sent.
		expected_size_bytes: expectedSizeBytesSchema,
		expected_sha256: contentHashSchema.optional(),
		// Lets a content write shrink the file sharply (see FILE_SHRINK_BLOCKED).
		allow_shrink: z.boolean().optional(),
	})
	.refine(
		(o) =>
			Object.entries(o).some(
				([key, v]) =>
					!['if_match', 'expected_size_bytes', 'expected_sha256', 'allow_shrink'].includes(key) &&
					v !== undefined,
			),
		'At least one field must be provided',
	)
	.superRefine((data, ctx) => {
		if (data.edits !== undefined && data.content !== undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'Pass either content (replace the whole file) or edits (change parts), not both',
				path: ['edits'],
			})
		}
		if (data.edits !== undefined && data.encoding === 'base64') {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'edits apply to text files; encoding base64 is not allowed with edits',
				path: ['encoding'],
			})
		}
		if (data.content === undefined) return
		// Without mime_type the stored type isn't known here, so the general cap
		// applies. Replacing a video's bytes needs mime_type in the same request.
		validateContent(data.content, data.encoding ?? 'utf8', ctx, maxFileSizeBytesFor(data.mime_type))
	})

export type UpdateFileInput = z.infer<typeof updateFileSchema>

export const fileListItemSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	name: z.string(),
	description: z.string().nullable(),
	kind: fileKindSchema.nullable(),
	tags: z.array(z.string()),
	mimeType: z.string(),
	sizeBytes: z.number().int().nonnegative(),
	storageKey: z.string(),
	createdBy: z.string().uuid(),
	createdAt: z.string(),
	updatedAt: z.string(),
})

export type FileListItem = z.infer<typeof fileListItemSchema>

// GET /files/tags: every tag in use in the workspace and how many files carry it,
// most-used first.
export const fileTagCountSchema = z.object({
	tag: z.string(),
	count: z.number().int().positive(),
})

export type FileTagCount = z.infer<typeof fileTagCountSchema>

// POST /files/tags/rename and /files/tags/merge. Both change a tag on every file in the
// workspace at once. The names are trimmed and lowercased like tags on write.
export const renameFileTagSchema = z.object({
	from: fileTagSchema,
	to: fileTagSchema,
})

export const mergeFileTagsSchema = z.object({
	from: fileTagSchema,
	into: fileTagSchema,
})

export const fileTagChangeResultSchema = z.object({
	from: z.string(),
	to: z.string(),
	files_changed: z.number().int().nonnegative(),
})

export type FileTagChangeResult = z.infer<typeof fileTagChangeResultSchema>

// GET /files/:id?format=text. `raw` (default) returns the stored bytes.
export const fileReadFormatSchema = z.enum(['raw', 'text'])
export type FileReadFormat = z.infer<typeof fileReadFormatSchema>

export const fileDetailSchema = fileListItemSchema.extend({
	content: z.string(),
	encoding: fileEncodingSchema,
	url: z.string().url(),
	annotations: fileAnnotationsSchema.default([]),
	// Present on a raw read of a large HTML file that is mostly embedded data:
	// how to read it as text instead. Comes before `content` in the JSON.
	readable_with: z.string().optional(),
	// Current content hash, to be echoed as if_match on the next save. Null only
	// for a row nobody has hashed yet; GET fills it in on first read.
	contentHash: contentHashSchema.nullable().optional(),
	// sha256 of the stored bytes and integrity warnings (a file that looks cut off). Set on
	// create and update responses.
	sha256: contentHashSchema.optional(),
	warnings: z.array(z.string()).optional(),
	// Set on create/update responses when the save succeeded but the viewer
	// will not render the content as written (e.g. outside resources in HTML).
	warning: z.string().optional(),
})

export type FileDetail = z.infer<typeof fileDetailSchema>

// Response of GET /files/:id?format=text for a text file: the words in the file
// rather than its bytes. For HTML, `content_text` is markdown extracted from the
// page and `extracted` is true; any other text file comes back unchanged
// (`extracted` false). Non-text files ignore format=text and return fileDetailSchema.
export const fileTextDetailSchema = fileListItemSchema.extend({
	content_text: z.string(),
	extracted: z.boolean(),
	// HTML only.
	title: z.string().nullable().optional(),
	meta_description: z.string().nullable().optional(),
	json_ld: z.array(z.unknown()).optional(),
	// The object this file was derived from or relates to, when an edge says so.
	source_object_id: z.string().uuid().optional(),
	url: z.string().url(),
	annotations: fileAnnotationsSchema.default([]),
	contentHash: contentHashSchema.nullable().optional(),
})

export type FileTextDetail = z.infer<typeof fileTextDetailSchema>

// -- Large files: direct-to-storage multipart upload ------------------------
// 1. POST /files/uploads            → upload id + one presigned PUT URL per part
// 2. PUT each part to its URL       → read the ETag response header of each
// 3. POST /files/uploads/:id/complete with the ETags → the file
// DELETE /files/uploads/:id abandons an upload.

export const startFileUploadSchema = z.object({
	name: fileNameSchema,
	description: z.string().max(1000).nullable().optional(),
	kind: fileKindSchema.nullable().optional(),
	tags: fileTagsSchema.optional(),
	mime_type: mimeTypeSchema,
	size_bytes: z
		.number()
		.int()
		.positive()
		.max(MAX_LARGE_FILE_SIZE_BYTES, `File exceeds ${MAX_LARGE_FILE_SIZE_BYTES} bytes`),
})

export type StartFileUploadInput = z.infer<typeof startFileUploadSchema>

export const fileUploadSessionSchema = z.object({
	upload_id: z.string().uuid(),
	file_id: z.string().uuid(),
	part_size: z.number().int().positive(),
	parts: z.array(z.object({ part_number: z.number().int().positive(), url: z.string().url() })),
	expires_at: z.string(),
})

export type FileUploadSession = z.infer<typeof fileUploadSessionSchema>

export const completeFileUploadSchema = z.object({
	parts: z
		.array(
			z.object({
				part_number: z.number().int().min(1).max(10_000),
				etag: z.string().min(1).max(200),
			}),
		)
		.min(1)
		.max(10_000),
})

export type CompleteFileUploadInput = z.infer<typeof completeFileUploadSchema>

// -- Sign a PDF on screen ------------------------------------------------------

/** The drawing is sent as a PNG of at most 300 KB (the base64 text is about a third longer). */
export const MAX_SIGNATURE_PNG_BYTES = 300 * 1024

export const signFileSchema = z.object({
	/** The drawn signature, a PNG with a transparent background, base64 encoded. */
	signature_png: z
		.string()
		.min(1)
		.max(Math.ceil((MAX_SIGNATURE_PNG_BYTES * 4) / 3) + 4),
})

export const signedFileSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	/** Signature pages in the signed copy, one per signing. */
	signature_pages: z.number().int().positive(),
	url: z.string(),
})

/** What a refused signing was refused for. The same words are the error_category of document_signed. */
export const signErrorCategorySchema = z.enum([
	'empty_drawing',
	'too_large',
	'encrypted',
	'save_failed',
])
export type SignErrorCategory = z.infer<typeof signErrorCategorySchema>
