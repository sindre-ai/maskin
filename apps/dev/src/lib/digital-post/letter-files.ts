/**
 * Saves a fetched Digital Post letter as workspace files, so agents read it with the normal file
 * tools (list_files, get_file). No new access path: whoever may read the workspace's files may
 * read the letters. That is a choice for the data processing check, not something this code
 * narrows.
 *
 * Proven against the mock and a test database only, not against Digital Post.
 *
 * Rules this keeps:
 * - Resolves only when every file is stored AND read back with the right hash. The poller sends
 *   the receipt (which deletes the letter from Digital Post) only after that.
 * - Safe to call again for the same letter: a file already stored under the letter's tag is only
 *   skipped when its bytes are read back and match what this letter would write. A row with no
 *   bytes (a crash between row and bytes, or a failed cleanup) is repaired, never counted.
 * - Sender content is untrusted. HTML and unknown types are stored as plain text or opaque
 *   bytes so the viewer never renders them, and each file says it is data, not instructions.
 * - Logs carry ids only, never labels, sender names or text.
 */
import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { files } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, sql } from 'drizzle-orm'
import { recordEvent } from '../events/record-event'
import { sha256Hex } from '../file-save'
import { fileStorageKey } from '../file-urls'
import { logger } from '../logger'
import { DIGITAL_POST_TAG, type StoredFileSpec, letterFileSpecs, letterTag } from './letter-specs'
import type { Letter } from './memo'
import { derivedPdfSpecs } from './pdf'
import type { LetterSink } from './poller'

export interface LetterFileSinkOptions {
	db: Database
	storage: StorageProvider
	workspaceId: string
	/** An existing actor that owns the files (files.created_by is a foreign key). */
	actorId: string
}

export class LetterStorageError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'LetterStorageError'
	}
}

export function createLetterFileSink(opts: LetterFileSinkOptions): LetterSink {
	const { db, storage, workspaceId, actorId } = opts

	async function storeOne(letter: Letter, spec: StoredFileSpec, tag: string): Promise<void> {
		const fileId = randomUUID()
		const storageKey = fileStorageKey(workspaceId, fileId)
		const hash = sha256Hex(spec.bytes)
		await db.insert(files).values({
			id: fileId,
			workspaceId,
			name: spec.name,
			description: spec.description,
			tags: [DIGITAL_POST_TAG, tag],
			mimeType: spec.mime,
			sizeBytes: spec.bytes.byteLength,
			storageKey,
			contentHash: hash,
			createdBy: actorId,
		})
		try {
			await storage.put(storageKey, spec.bytes)
			// Read it back: the receipt deletes the original, so "stored" has to mean "readable".
			const back = await storage.get(storageKey)
			if (sha256Hex(back) !== hash) throw new LetterStorageError('Stored bytes do not match')
		} catch (err) {
			await db
				.delete(files)
				.where(eq(files.id, fileId))
				.catch((cleanupErr) =>
					logger.error('Digital Post: could not remove file row after a failed save', {
						letterId: letter.id,
						error: String(cleanupErr),
					}),
				)
			await storage.delete(storageKey).catch(() => undefined)
			throw err
		}
		try {
			await recordEvent(db, {
				workspaceId,
				actorId,
				action: 'created',
				entityType: 'file',
				entityId: fileId,
				data: {
					id: fileId,
					name: spec.name,
					mimeType: spec.mime,
					sizeBytes: spec.bytes.byteLength,
				},
			})
		} catch (err) {
			logger.error('Digital Post: audit event for a letter file failed', {
				letterId: letter.id,
				fileId,
				error: String(err),
			})
		}
	}

	async function bytesMatch(storageKey: string, hash: string): Promise<boolean> {
		try {
			return sha256Hex(await storage.get(storageKey)) === hash
		} catch {
			return false
		}
	}

	/** A row exists but its bytes are missing or wrong: write them again and read them back. */
	async function repairOne(
		letter: Letter,
		spec: StoredFileSpec,
		row: { id: string; storageKey: string },
	): Promise<void> {
		const hash = sha256Hex(spec.bytes)
		await storage.put(row.storageKey, spec.bytes)
		if (!(await bytesMatch(row.storageKey, hash))) {
			throw new LetterStorageError('Stored bytes do not match')
		}
		await db
			.update(files)
			.set({
				mimeType: spec.mime,
				sizeBytes: spec.bytes.byteLength,
				contentHash: hash,
				description: spec.description,
			})
			.where(eq(files.id, row.id))
		logger.info('Digital Post: repaired a letter file with missing bytes', {
			letterId: letter.id,
			fileId: row.id,
		})
	}

	return {
		async save(letter) {
			const tag = letterTag(letter.id)
			const specs = letterFileSpecs(letter)
			// The PDF is a convenience. Whatever goes wrong making it must never hold back the receipt.
			try {
				const taken = new Set(specs.map((s) => s.name))
				for (const pdf of await derivedPdfSpecs(letter)) {
					if (!taken.has(pdf.name)) specs.push(pdf)
				}
			} catch (err) {
				logger.warn('Digital Post: could not make a PDF, storing the letter without it', {
					letterId: letter.id,
					error: String(err),
				})
			}
			const names = new Set(specs.map((s) => s.name))
			if (names.size !== specs.length)
				throw new LetterStorageError('Two files in a letter share a name')

			const existing = await db
				.select({ id: files.id, name: files.name, storageKey: files.storageKey })
				.from(files)
				.where(and(eq(files.workspaceId, workspaceId), sql`${files.tags} @> ARRAY[${tag}]::text[]`))
			const rowsByName = new Map<string, typeof existing>()
			for (const r of existing) rowsByName.set(r.name, [...(rowsByName.get(r.name) ?? []), r])

			for (const spec of specs) {
				const rows = rowsByName.get(spec.name) ?? []
				const hash = sha256Hex(spec.bytes)
				// A row only counts as stored when its bytes are readable and match.
				let stored = false
				for (const r of rows) {
					if (await bytesMatch(r.storageKey, hash)) {
						stored = true
						break
					}
				}
				if (stored) continue
				const [broken] = rows
				if (broken) await repairOne(letter, spec, broken)
				else await storeOne(letter, spec, tag)
			}
			logger.info('Digital Post letter stored', { letterId: letter.id, files: specs.length })
		},
	}
}
