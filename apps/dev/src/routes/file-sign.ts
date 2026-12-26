import { randomUUID } from 'node:crypto'
import { OpenAPIHono, type RouteHandler, createRoute } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, files, objects, relationships } from '@maskin/db/schema'
import {
	MAX_FILE_SIZE_BYTES,
	type SignErrorCategory,
	signFileSchema,
	signedFileSchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray } from 'drizzle-orm'
import { trackDocumentSigned } from '../lib/analytics/file-events'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import {
	type ApiErrorCodeType as ApiErrorCode,
	createApiError,
	validationFailureHook,
} from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { sha256Hex } from '../lib/file-save'
import { fileStorageKey, fileViewerUrl, frontendBaseUrl } from '../lib/file-urls'
import { logger } from '../lib/logger'
import { requestClientIp } from '../lib/oauth-server/client-ip'
import { errorSchema, idParamSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import {
	SignError,
	addSignaturePage,
	readSignatureDrawing,
	replaceControlChars,
} from '../lib/pdf-signature'
import { openLinkConflictTarget, openLinks } from '../lib/relationship-links'
import { recordFileCreated } from '../lib/stored-file'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
		workspaceRole?: string
		storageProvider: StorageProvider
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const PDF_MIME = 'application/pdf'

// -- POST /:id/sign — Sign a PDF on screen -------------------------------------

const signFileRoute = createRoute({
	method: 'post',
	path: '/{id}/sign',
	'x-viewer-policy': 'writer',
	tags: ['Files'],
	summary: 'Sign a PDF on screen',
	description:
		'Only a person from their own client can sign: an agent, or a call through MCP, is refused (403). Adds a signature page at the end of the PDF and saves the result as a new file next to the original, on every record the original is attached to. The original is never changed.',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: signFileSchema } } },
	},
	responses: {
		201: {
			content: { 'application/json': { schema: signedFileSchema } },
			description: 'Signed copy saved',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The file cannot be signed, or the drawing is empty',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Only a person with write access can sign',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
		413: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The PDF is over the size limit',
		},
		500: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The signed copy could not be saved',
		},
	},
})

/** What each refusal says to the person, and the status it comes back with. */
const REFUSALS: Record<
	SignErrorCategory,
	{ status: 400 | 413 | 500; code: ApiErrorCode; message: string }
> = {
	empty_drawing: {
		status: 400,
		code: 'VALIDATION_ERROR',
		message: 'Draw your signature before you confirm.',
	},
	too_large: {
		status: 413,
		code: 'BAD_REQUEST',
		message: 'This PDF is over 10 MB and cannot be signed here.',
	},
	encrypted: {
		status: 400,
		code: 'VALIDATION_ERROR',
		message: 'This PDF is password protected. Remove the password and try again.',
	},
	save_failed: {
		status: 500,
		code: 'INTERNAL_ERROR',
		message: 'The signed copy could not be saved. Try again.',
	},
}

/** A file name that is safe on every system: no path characters, no control characters. */
function signedName(signerName: string): string {
	const clean = replaceControlChars(signerName, '-')
		.replace(/[\\/:*?"<>|]/g, '-')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 100)
	return `${clean || 'signed'}-signed.pdf`
}

/** True when the original is attached to a company record. Read before saving, so a refusal can say it too. */
async function isOnCompany(db: Database, fileId: string): Promise<boolean> {
	const links = await db
		.select({ sourceId: relationships.sourceId })
		.from(relationships)
		.where(
			and(
				openLinks,
				eq(relationships.type, 'attached'),
				eq(relationships.sourceType, 'object'),
				eq(relationships.targetType, 'file'),
				eq(relationships.targetId, fileId),
			),
		)
	if (links.length === 0) return false
	const [company] = await db
		.select({ id: objects.id })
		.from(objects)
		.where(
			and(
				inArray(
					objects.id,
					links.map((l) => l.sourceId),
				),
				eq(objects.type, 'company'),
			),
		)
		.limit(1)
	return Boolean(company)
}

app.openapi(signFileRoute, (async (c) => {
	// The signature is personal. A call from an agent is refused, and so is a model that holds a
	// person's key and reaches us through MCP: the same two tests as the done-when ticks.
	if (c.get('actorType') !== 'human' || c.req.header(CLIENT_SOURCE_HEADER) === 'mcp') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can sign a document.'), 403)
	}
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const db = c.get('db')
	const storage = c.get('storageProvider')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const [original] = await db
		.select()
		.from(files)
		.where(and(eq(files.id, id), eq(files.workspaceId, workspaceId)))
		.limit(1)
	if (!original) return c.json(createApiError('NOT_FOUND', 'File not found'), 404)
	if (original.mimeType !== PDF_MIME) {
		return c.json(createApiError('VALIDATION_ERROR', 'Only a PDF can be signed.'), 400)
	}

	let frontendUrl: string
	try {
		frontendUrl = frontendBaseUrl()
	} catch (err) {
		logger.error('Cannot mint file URL', { error: String(err) })
		return c.json(createApiError('INTERNAL_ERROR', 'File URL not configured'), 500)
	}

	// From here on this is a signing, and it ends in exactly one document_signed event.
	const onCompany = await isOnCompany(db, original.id).catch(() => false)
	let originalSignaturePages = 0
	const signedAt = new Date()
	// extractClientIp inside: the forwarded header is believed only when the socket is a trusted proxy.
	const ip = requestClientIp(c)
	const userAgent = c.req.header('User-Agent') ?? ''

	try {
		const drawing = readSignatureDrawing(body.signature_png)
		if (original.sizeBytes > MAX_FILE_SIZE_BYTES) {
			throw new SignError('too_large', 'The PDF is over the size limit.')
		}
		const originalBytes = await storage.get(original.storageKey)
		if (originalBytes.byteLength > MAX_FILE_SIZE_BYTES) {
			throw new SignError('too_large', 'The PDF is over the size limit.')
		}
		const [signer] = await db
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
		const signerName = signer?.name?.trim() || 'Unknown'
		const originalSha256 = sha256Hex(originalBytes)

		const { bytes, signaturePages } = await addSignaturePage({
			original: originalBytes,
			drawingPng: drawing.png,
			signerName,
			signedAt,
			originalSha256,
			originalFileId: original.id,
			ip,
			userAgent,
		})
		originalSignaturePages = signaturePages - 1
		const signedBytes = Buffer.from(bytes)
		if (signedBytes.byteLength > MAX_FILE_SIZE_BYTES) {
			throw new SignError('too_large', 'The signed PDF would be over the size limit.')
		}
		const signedSha256 = sha256Hex(signedBytes)

		// Bytes first, rows second: a failure leaves at worst a stored object nobody points at, never a
		// file row without bytes. The rows, the links and the audit events commit together.
		const fileId = randomUUID()
		const storageKey = fileStorageKey(workspaceId, fileId)
		try {
			await storage.put(storageKey, signedBytes)
		} catch (err) {
			logger.error('Signed copy: storage put failed', { workspaceId, fileId, error: String(err) })
			throw new SignError('save_failed', 'The signed copy could not be stored.')
		}

		const name = signedName(signerName)
		let created: typeof files.$inferSelect
		try {
			created = await db.transaction(async (tx) => {
				const [row] = await tx
					.insert(files)
					.values({
						id: fileId,
						workspaceId,
						name,
						description: `Signed copy of ${original.name}`,
						kind: original.kind,
						tags: original.tags,
						mimeType: PDF_MIME,
						sizeBytes: signedBytes.byteLength,
						storageKey,
						contentHash: signedSha256,
						createdBy: actorId,
					})
					.returning()
				if (!row) throw new Error('Insert returned no row')

				// Every record the original is attached to, not only one.
				const attached = await tx
					.select({ sourceType: relationships.sourceType, sourceId: relationships.sourceId })
					.from(relationships)
					.where(
						and(
							openLinks,
							eq(relationships.type, 'attached'),
							eq(relationships.targetType, 'file'),
							eq(relationships.targetId, original.id),
						),
					)
				const links = [
					...attached.map((a) => ({
						sourceType: a.sourceType,
						sourceId: a.sourceId,
						targetType: 'file',
						targetId: row.id,
						type: 'attached',
						createdBy: actorId,
					})),
					{
						sourceType: 'file',
						sourceId: row.id,
						targetType: 'file',
						targetId: original.id,
						type: 'derived_from',
						createdBy: actorId,
					},
				]
				await tx.insert(relationships).values(links).onConflictDoNothing(openLinkConflictTarget)

				await recordFileCreated(tx as unknown as Database, { file: row, actorId })
				await recordEvent(tx as unknown as Database, {
					workspaceId,
					actorId,
					action: 'signed',
					entityType: 'file',
					entityId: row.id,
					data: {
						original_file_id: original.id,
						original_sha256: originalSha256,
						signed_sha256: signedSha256,
						signer_id: actorId,
						signer_name: signerName,
						signed_at: signedAt.toISOString(),
						ip_address: ip,
						user_agent: userAgent.slice(0, 300),
						signature_pages: signaturePages,
					},
				})
				return row
			})
		} catch (err) {
			logger.error('Signed copy: database write failed', {
				workspaceId,
				fileId,
				error: String(err),
			})
			await storage.delete(storageKey).catch((cleanupErr) => {
				logger.error('Signed copy: orphan object left after a failed write', {
					storageKey,
					error: String(cleanupErr),
				})
			})
			throw new SignError('save_failed', 'The signed copy could not be saved.')
		}

		await trackDocumentSigned({
			workspaceId,
			actorId,
			signaturePages,
			failed: false,
			onCompany,
			errorCategory: '',
		}).catch((err) => logger.warn('document_signed not sent', { error: String(err) }))

		return c.json(
			{
				id: created.id,
				name: created.name,
				signature_pages: signaturePages,
				url: fileViewerUrl(frontendUrl, workspaceId, created.id),
			},
			201,
		)
	} catch (err) {
		const category: SignErrorCategory = err instanceof SignError ? err.category : 'save_failed'
		if (!(err instanceof SignError)) {
			logger.error('Signing failed unexpectedly', { workspaceId, fileId: id, error: String(err) })
		}
		await trackDocumentSigned({
			workspaceId,
			actorId,
			signaturePages: originalSignaturePages,
			failed: true,
			onCompany,
			errorCategory: category,
		}).catch((trackErr) => logger.warn('document_signed not sent', { error: String(trackErr) }))
		const refusal = REFUSALS[category]
		return c.json(createApiError(refusal.code, refusal.message), refusal.status)
	}
}) as RouteHandler<typeof signFileRoute, Env>)

export default app
