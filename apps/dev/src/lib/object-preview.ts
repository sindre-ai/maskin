import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { files, objects, relationships } from '@maskin/db/schema'
import {
	type ObjectPreview,
	PREVIEW_KIND_KEY,
	type PreviewDetail,
	type PreviewMedia,
	type PreviewRecipient,
} from '@maskin/shared'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { readAttachmentIds } from './email-attachments'
import { listProviders } from './integrations/registry'
import type { DeliverableBodyBlock, DeliverableField, DeliverableKind } from './integrations/types'
import { openLinks } from './relationship-links'

/**
 * The `preview` of an object, computed from its current text and `metadata.kind`.
 *
 * The kinds come from the providers' `deliverables` declarations, so a provider that
 * declares one gets previews everywhere with no change here. An object whose kind no
 * provider declares (or without one) has no preview, and reads exactly as before.
 *
 * Reading never fails on bad data: a draft with a malformed address still previews,
 * with a warning, because the person looking at it is the one who fixes it.
 */

interface RegisteredKind {
	provider: string
	deliverable: DeliverableKind
}

let kindIndex: Map<string, RegisteredKind> | null = null

function kinds(): Map<string, RegisteredKind> {
	if (kindIndex) return kindIndex
	const index = new Map<string, RegisteredKind>()
	for (const { config } of listProviders()) {
		for (const deliverable of config.deliverables ?? []) {
			// First declaration wins; the contract test asserts kinds are unique.
			if (!index.has(deliverable.kind))
				index.set(deliverable.kind, { provider: config.name, deliverable })
		}
	}
	kindIndex = index
	return index
}

/** Every declared kind, for tests and for agent-facing docs. */
export function listDeliverableKinds(): RegisteredKind[] {
	return [...kinds().values()]
}

/** The declaration behind `metadata.kind`, or null when nothing delivers that kind. */
export function getDeliverableKind(kind: unknown): RegisteredKind | null {
	return typeof kind === 'string' ? (kinds().get(kind) ?? null) : null
}

/**
 * The kind an object is of: its `metadata.kind` when a provider declares it, otherwise the
 * kind whose `alsoMatches` pairs all hold in its metadata (a LinkedIn post filed with
 * `content_type: linkedin_post`, a sales task with `channel: linkedin_dm`). An explicit kind always wins.
 */
function kindOf(metadata: Record<string, unknown>): RegisteredKind | null {
	const declared = getDeliverableKind(metadata[PREVIEW_KIND_KEY])
	if (declared) return declared
	for (const registered of kinds().values()) {
		const pairs = registered.deliverable.alsoMatches
		if (pairs?.length && pairs.every((p) => metadata[p.key] === p.value)) return registered
	}
	return null
}

/**
 * The message inside content that carries more than the message: the lines between the
 * block's start marker and its end marker (or the end of the content). Content without the
 * start marker is the message as it stands, so an object written without the header still
 * previews.
 */
function readBodyBlock(content: string, block: DeliverableBodyBlock): string {
	const lines = content.split(/\r?\n/)
	const from = lines.findIndex((line) => line.trim() === block.start)
	if (from === -1) return content
	const rest = lines.slice(from + 1)
	const to = block.end ? rest.findIndex((line) => line.trim() === block.end) : -1
	return (to === -1 ? rest : rest.slice(0, to)).join('\n').trim()
}

// Older drafts keep the subject as the first line of the text ("Subject: Hello"),
// because a decision card had no subject field. Read it from there when the
// metadata has none, so nothing already written needs rewriting.
const SUBJECT_LINE = /^subject:[ \t]*(\S.*?)[ \t]*(?:\r?\n|$)/i

// `**bold**` or `__bold__` around at least one word, on one line.
const MARKDOWN_EMPHASIS = /(\*\*|__)(?=\S)[^\n]*?\S\1/

function stringField(metadata: Record<string, unknown>, key: string): string {
	const value = metadata[key]
	// A list of ids (attachment_file_ids) reads like the comma separated string.
	if (Array.isArray(value)) {
		return value.flatMap((v) => (typeof v === 'string' && v.trim() ? [v.trim()] : [])).join(', ')
	}
	return typeof value === 'string' ? value.trim() : ''
}

function parseRecipients(raw: string, role: PreviewRecipient['role']): PreviewRecipient[] {
	return raw
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const angle = part.match(/^(.*)<([^<>]+)>$/)
			if (!angle) return { role, name: null, address: part }
			const name = (angle[1] ?? '').trim().replace(/^"|"$/g, '').trim()
			return { role, name: name || null, address: (angle[2] ?? '').trim() }
		})
}

function looksLikeAddress(value: string): boolean {
	return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)
}

function isRecipientsField(field: DeliverableField) {
	return field.type === 'recipients'
}

export function buildObjectPreview(object: {
	content: string | null
	metadata: unknown
}): ObjectPreview | null {
	const metadata =
		object.metadata && typeof object.metadata === 'object' && !Array.isArray(object.metadata)
			? (object.metadata as Record<string, unknown>)
			: null
	if (!metadata) return null
	const registered = kindOf(metadata)
	if (!registered) return null
	const { provider, deliverable } = registered

	let body = object.content ?? ''
	if (deliverable.bodyBlock) body = readBodyBlock(body, deliverable.bodyBlock)
	const recipients: PreviewRecipient[] = []
	const details: PreviewDetail[] = []
	let subject: string | null = null
	let context: string | null = null
	let author: string | null = null
	let headline: string | null = null
	const missing: string[] = []
	const warnings: string[] = []

	for (const field of deliverable.fields) {
		let value = stringField(metadata, field.key)
		if (!value && field.slot === 'subject') {
			const legacy = SUBJECT_LINE.exec(body.trimStart())
			if (legacy?.[1]) {
				value = legacy[1]
				body = body
					.trimStart()
					.slice(legacy[0].length)
					.replace(/^\r?\n/, '')
			}
		}
		if (!value) {
			if (field.required) missing.push(field.label)
			else if (field.recommended) warnings.push(`${field.label} is not filed.`)
			continue
		}
		if (field.maxLength && value.length > field.maxLength) {
			warnings.push(`${field.label} is longer than ${field.maxLength} characters.`)
		}
		if (isRecipientsField(field)) {
			const parsed = parseRecipients(value, field.role ?? 'to')
			for (const r of parsed) {
				if (field.address === 'email' && r.address && !looksLikeAddress(r.address)) {
					warnings.push(`"${r.address}" does not look like an email address.`)
				}
			}
			recipients.push(...parsed)
		} else if (field.slot === 'subject') {
			subject = value
		} else if (field.slot === 'context') {
			context = value
		} else if (field.slot === 'author') {
			author = value
		} else if (field.slot === 'headline') {
			headline = value
		} else if (field.slot !== 'hidden') {
			details.push({ label: field.label, value })
		}
	}

	const rule = deliverable.requireOneOf
	if (
		rule &&
		stringField(metadata, rule.whenFiled) &&
		!rule.oneOf.some((key) => stringField(metadata, key))
	) {
		missing.push(rule.label)
	}

	if (!body.trim()) missing.push('Message')
	const maxLength = deliverable.bodyMaxLength ?? null
	if (maxLength && body.length > maxLength) {
		warnings.push(`The text is ${body.length - maxLength} characters over the ${maxLength} limit.`)
	}

	// A post goes out as typed: **bold** is not formatting on any of the three networks, so the
	// stars would be published. Said on the preview so every client shows the same warning.
	if (deliverable.showsMedia && MARKDOWN_EMPHASIS.test(body)) {
		warnings.push(
			`Bold marks like **this** are not formatting on ${deliverable.label.replace(/ post$/i, '')}. They will be published as typed.`,
		)
	}

	return {
		kind: deliverable.kind,
		label: deliverable.label,
		provider,
		recipients,
		subject,
		details,
		context,
		body,
		// Only a post that names an author gets the key, so every other preview is unchanged.
		...(author || headline ? { author: { name: author, headline } } : {}),
		maxLength,
		missing,
		warnings,
		content_hash: previewContentHash({
			kind: deliverable.kind,
			recipients,
			subject,
			details,
			body,
		}),
	}
}

/**
 * What an approval is bound to: who it goes to, the subject, where it is published (the
 * detail lines) and the text. Anything else on the object (status, driver, a comment) can
 * change without changing what would be sent. A kind with no detail lines hashes exactly as
 * it did before they existed, so approvals already given stay valid.
 */
export function previewContentHash(parts: {
	kind: string
	recipients: PreviewRecipient[]
	subject: string | null
	details?: PreviewDetail[]
	body: string
}): string {
	const who = parts.recipients
		.map((r) => `${r.role}:${(r.address ?? r.name ?? '').toLowerCase()}`)
		.sort()
	const hashed: unknown[] = [parts.kind, who, parts.subject ?? '', parts.body]
	if (parts.details?.length) hashed.push(parts.details.map((d) => [d.label, d.value]))
	return createHash('sha256').update(JSON.stringify(hashed)).digest('hex')
}

// ---------------------------------------------------------------------------
// Media: the pictures and video of a post, part of the preview and of the hash
// an approval is bound to. Moved here from preview-media.ts when the chat
// redesign merged with main, so there is one preview module, not two.
// ---------------------------------------------------------------------------

export const PREVIEW_MEDIA_MAX = 20

/** The label an Instagram post without a picture adds to the preview's missing list. */
export const PICTURE_MISSING = 'Picture'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function showable(mimeType: string): boolean {
	const type = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
	return IMAGE_TYPES.has(type) || type.startsWith('video/')
}

export async function loadPreviewMedia(
	db: Database,
	workspaceId: string,
	objectId: string,
): Promise<PreviewMedia[]> {
	const [object] = await db
		.select({ metadata: objects.metadata })
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) return []

	const listed = readAttachmentIds(object.metadata).filter((id) => UUID.test(id))
	const listedRows = listed.length
		? await db
				.select({ id: files.id, name: files.name, mimeType: files.mimeType })
				.from(files)
				.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, listed)))
		: []
	const byId = new Map(listedRows.map((row) => [row.id, row]))
	const fromMetadata = listed.flatMap((id) => {
		const row = byId.get(id)
		return row ? [row] : []
	})

	const attached = await db
		.select({ id: files.id, name: files.name, mimeType: files.mimeType })
		.from(relationships)
		.innerJoin(files, eq(files.id, relationships.targetId))
		.where(
			and(
				openLinks,
				eq(relationships.sourceType, 'object'),
				eq(relationships.sourceId, objectId),
				eq(relationships.targetType, 'file'),
				eq(relationships.type, 'attached'),
				eq(files.workspaceId, workspaceId),
			),
		)
		// The id breaks a tie between edges written in the same instant, so the order is stable.
		.orderBy(asc(relationships.createdAt), asc(relationships.id))

	const seen = new Set<string>()
	const media: PreviewMedia[] = []
	for (const row of [...fromMetadata, ...attached]) {
		if (seen.has(row.id) || !showable(row.mimeType)) continue
		seen.add(row.id)
		media.push({ file_id: row.id, name: row.name, mime_type: row.mimeType })
		if (media.length >= PREVIEW_MEDIA_MAX) break
	}
	return media
}

/**
 * Binds the pictures to the approval fingerprint. The same file ids in the same order give the
 * same hash; a post with none keeps the hash of its text, so nothing approved before changes.
 */
export function mediaContentHash(textHash: string, media: PreviewMedia[]): string {
	if (media.length === 0) return textHash
	return createHash('sha256')
		.update(JSON.stringify([textHash, 'media', media.map((m) => m.file_id)]))
		.digest('hex')
}

/**
 * Adds `media` to the preview of a post kind and binds it into `content_hash`; every other kind
 * is returned as it is. A preview that already carries `media` is returned as it is, so calling
 * this twice never hashes twice.
 */
export async function withPreviewMedia(
	db: Database,
	workspaceId: string,
	objectId: string,
	preview: ObjectPreview,
): Promise<ObjectPreview> {
	if (preview.media) return preview
	if (!getDeliverableKind(preview.kind)?.deliverable.showsMedia) return preview
	const media = await loadPreviewMedia(db, workspaceId, objectId)
	// Instagram cannot publish text only, so a post with no picture is missing one and cannot be
	// approved. LinkedIn and Facebook posts do not need a picture.
	const needsPicture = preview.kind === 'instagram_post' && media.length === 0
	return {
		...preview,
		media,
		...(needsPicture ? { missing: [...preview.missing, PICTURE_MISSING] } : {}),
		content_hash: mediaContentHash(preview.content_hash, media),
	}
}

/**
 * The preview an approval is checked against: the text preview with its pictures. Every place
 * that records, checks or releases an approval of an object reads it through here, so they all
 * agree on one hash. Null when the object is not a previewable draft.
 */
export async function buildApprovalPreview(
	db: Database,
	object: { id: string; workspaceId: string; content: string | null; metadata: unknown },
): Promise<ObjectPreview | null> {
	const preview = buildObjectPreview(object)
	return preview ? withPreviewMedia(db, object.workspaceId, object.id, preview) : null
}
