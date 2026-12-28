import { type Hash, createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import type { StorageProvider } from '@maskin/storage'
import { logger } from './logger'

/** Default cap for a raw upload. Raise it with UPLOAD_MAX_FILE_BYTES. */
export const DEFAULT_UPLOAD_MAX_FILE_BYTES = 100 * 1024 * 1024

/**
 * The cap for POST /api/files/upload, read from UPLOAD_MAX_FILE_BYTES. A missing, non-numeric
 * or non-positive value falls back to the default, so a typo in the env cannot switch the cap off.
 */
export function uploadMaxFileBytes(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.UPLOAD_MAX_FILE_BYTES)
	return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_UPLOAD_MAX_FILE_BYTES
}

// The extensions an agent uploads from its sandbox. The request's Content-Type is never used:
// curl --data-binary sends application/x-www-form-urlencoded unless told otherwise.
const MIME_BY_EXTENSION: Record<string, string> = {
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	pdf: 'application/pdf',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml',
	csv: 'text/csv',
	json: 'application/json',
	zip: 'application/zip',
	txt: 'text/plain',
	md: 'text/markdown',
	html: 'text/html',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
}

/** The MIME type for a file name's extension, or undefined when it is not one we know. */
export function inferMimeType(name: string): string | undefined {
	const dot = name.lastIndexOf('.')
	if (dot < 0) return undefined
	return MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()]
}

/** The body went past the cap. */
export class UploadTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`Upload is larger than ${maxBytes} bytes`)
		this.name = 'UploadTooLargeError'
	}
}

/** The body ended before the number of bytes the client announced in Content-Length. */
export class UploadIncompleteError extends Error {
	constructor(
		readonly received: number,
		readonly announced: number,
	) {
		super(`Upload ended after ${received} of ${announced} bytes`)
		this.name = 'UploadIncompleteError'
	}
}

/**
 * Counts the bytes and hashes them on the way through. Errors the stream the moment the count
 * passes the cap, so nothing past the cap is ever handed to storage.
 */
class CountingHashTransform extends Transform {
	bytes = 0
	private readonly hash: Hash = createHash('sha256')

	constructor(private readonly maxBytes: number) {
		super()
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		callback: (error?: Error | null, data?: Buffer) => void,
	) {
		this.bytes += chunk.length
		if (this.bytes > this.maxBytes) {
			callback(new UploadTooLargeError(this.maxBytes))
			return
		}
		this.hash.update(chunk)
		callback(null, chunk)
	}

	digest(): string {
		return this.hash.digest('hex')
	}
}

export interface StreamedObject {
	sizeBytes: number
	sha256: string
}

/**
 * Streams a request body into storage at `key`, counting bytes and computing sha256 on the way.
 * Memory stays at a few parts, whatever the size of the body. On any failure (over the cap, a
 * body that ends early, a stream error, a storage error) the partial object is deleted and the
 * error is thrown.
 *
 * `announcedBytes` is the Content-Length, when the client sent one: a body that ends with fewer
 * bytes was cut off, and storage would otherwise keep the truncated copy as if it were whole.
 */
export async function streamBodyToStorage(
	storage: StorageProvider,
	key: string,
	body: ReadableStream<Uint8Array>,
	options: { maxBytes: number; announcedBytes?: number },
): Promise<StreamedObject> {
	const source = Readable.fromWeb(body as unknown as NodeWebReadableStream<Uint8Array>)
	const counter = new CountingHashTransform(options.maxBytes)
	// pipe() does not forward errors, and a source that fails mid-way would leave storage
	// waiting for an end that never comes.
	source.on('error', (err) => counter.destroy(err))
	source.pipe(counter)

	try {
		await storage.put(key, counter)
	} catch (err) {
		source.destroy()
		counter.destroy()
		await removePartialObject(storage, key)
		// The transform's own error is the cause worth reporting, not the storage client's wrapper.
		throw counterFailure(counter) ?? err
	}

	if (options.announcedBytes !== undefined && counter.bytes < options.announcedBytes) {
		await removePartialObject(storage, key)
		throw new UploadIncompleteError(counter.bytes, options.announcedBytes)
	}
	return { sizeBytes: counter.bytes, sha256: counter.digest() }
}

function counterFailure(counter: Transform): Error | undefined {
	const err = counter.errored
	return err instanceof UploadTooLargeError ? err : undefined
}

/** Deletes what a failed upload left in storage. Never throws: the caller is already failing. */
export async function removePartialObject(storage: StorageProvider, key: string): Promise<void> {
	try {
		await storage.delete(key)
	} catch (err) {
		logger.error('Failed to delete the object of a failed upload (orphan left)', {
			storageKey: key,
			error: String(err),
		})
	}
}
