/**
 * Client for the Digital Post receiver API (REST_PULL): list memos, fetch one, send its receipt.
 *
 * TEST ENVIRONMENT ONLY. The base URL is checked before any call and must be a host under
 * test.digitalpost.dk. A plain-http localhost mock is allowed only when the caller opts in
 * (tests and the local mock run), never from env.
 *
 * Proven against the local mock only. Paths, the receipt body and the list shape follow the
 * receiver probe, which was written from the spec and never ran against Digital Post.
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { isValidMemoId } from './memo'

export const DEFAULT_TEST_BASE = 'https://api.test.digitalpost.dk/apis/v1'
const TEST_HOST_SUFFIX = '.test.digitalpost.dk'
const MOCK_HOSTS = new Set(['localhost', '127.0.0.1'])
/** One memo is a letter with attachments. Anything bigger is refused rather than held in memory. */
export const MAX_RESPONSE_BYTES = 60 * 1024 * 1024

export class DigitalPostHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message)
		this.name = 'DigitalPostHttpError'
	}

	/** Waiting can help: rate limit, server trouble, timeout. A 4xx other than 408/429 will not change. */
	get retryable(): boolean {
		return this.status === 408 || this.status === 429 || this.status >= 500
	}
}

export class DigitalPostNetworkError extends Error {
	readonly retryable = true
	constructor(message: string) {
		super(message)
		this.name = 'DigitalPostNetworkError'
	}
}

export class NotTestEnvironmentError extends Error {
	constructor(host: string) {
		super(`Refusing ${host}: not the Digital Post test environment`)
		this.name = 'NotTestEnvironmentError'
	}
}

/** Errors worth another try. Unknown errors are not retried. */
export function isRetryableError(err: unknown): boolean {
	return (
		(err instanceof DigitalPostHttpError || err instanceof DigitalPostNetworkError) && err.retryable
	)
}

/** Throws NotTestEnvironmentError unless the URL is the Digital Post test environment. */
export function resolveBase(raw: string, opts: { allowMock?: boolean } = {}): URL {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new NotTestEnvironmentError('(not a URL)')
	}
	if (url.username || url.password) throw new NotTestEnvironmentError(url.hostname)
	const host = url.hostname.toLowerCase()
	const isTest = url.protocol === 'https:' && host.endsWith(TEST_HOST_SUFFIX)
	const isMock = opts.allowMock === true && MOCK_HOSTS.has(host)
	if (!isTest && !isMock) throw new NotTestEnvironmentError(host)
	return url
}

export interface TransportRequest {
	method: 'GET' | 'POST'
	/** Path under the base URL, starting with a slash. */
	path: string
	accept: string
	body?: unknown
}
export interface TransportResponse {
	status: number
	text: string
}
export type Transport = (req: TransportRequest) => Promise<TransportResponse>

export interface HttpsTransportOptions {
	base: URL
	/** The receiver system's authorisation header value, from Administrativ Adgang. */
	authHeader: string
	/** PEM text or Buffer of the OCES3 TEST certificate and its key. */
	cert: string | Buffer
	key: string | Buffer
	/** Extra CA, for the local mock only. */
	ca?: string | Buffer
	timeoutMs?: number
}

/** Real transport: mutual TLS to the test API (https), or plain http to a localhost mock. */
export function createNodeTransport(opts: HttpsTransportOptions): Transport {
	const { base, authHeader } = opts
	const isHttps = base.protocol === 'https:'
	const agent = isHttps
		? new https.Agent({ cert: opts.cert, key: opts.key, ca: opts.ca, keepAlive: true })
		: undefined
	const timeoutMs = opts.timeoutMs ?? 30_000
	return (req) =>
		new Promise((resolve, reject) => {
			const payload = req.body === undefined ? undefined : JSON.stringify(req.body)
			const options = {
				agent,
				method: req.method,
				hostname: base.hostname,
				port: base.port || (isHttps ? 443 : 80),
				path: base.pathname.replace(/\/$/, '') + req.path,
				headers: {
					Authorization: authHeader,
					Accept: req.accept,
					...(payload ? { 'Content-Type': 'application/json' } : {}),
				},
			}
			const onResponse = (res: http.IncomingMessage) => {
				const chunks: Buffer[] = []
				let size = 0
				res.on('data', (c: Buffer) => {
					size += c.length
					if (size > MAX_RESPONSE_BYTES) {
						res.destroy()
						// 413: bigger than we will hold, so retrying cannot help.
						reject(new DigitalPostHttpError(413, 'Response too large'))
						return
					}
					chunks.push(c)
				})
				res.on('end', () =>
					resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
				)
				res.on('error', (e) => reject(new DigitalPostNetworkError(e.message)))
			}
			const r = isHttps ? https.request(options, onResponse) : http.request(options, onResponse)
			r.setTimeout(timeoutMs, () => r.destroy(new Error(`Timed out after ${timeoutMs} ms`)))
			r.on('error', (e) => reject(new DigitalPostNetworkError(e.message)))
			if (payload) r.write(payload)
			r.end()
		})
}

/** Reads the certificate files named in config. Throws if a file is missing. */
export function readCertFiles(certPath: string, keyPath: string, caPath?: string) {
	return {
		cert: fs.readFileSync(certPath),
		key: fs.readFileSync(keyPath),
		ca: caPath ? fs.readFileSync(caPath) : undefined,
	}
}

export interface MemoList {
	/** Ids that passed the id check, in the order Digital Post listed them. */
	ids: string[]
	/** Ids Digital Post listed that cannot be used in a path. They are never fetched. */
	invalid: string[]
}

export interface MemoClient {
	listMemos(): Promise<MemoList>
	/** The memo XML. */
	fetchMemo(id: string): Promise<string>
	/** Tells Digital Post the letter is received. THIS DELETES IT from Digital Post: save first. */
	sendReceipt(id: string): Promise<void>
}

function failed(what: string, res: TransportResponse): DigitalPostHttpError {
	return new DigitalPostHttpError(res.status, `${what} failed with HTTP ${res.status}`)
}

export function createMemoClient(
	transport: Transport,
	now: () => Date = () => new Date(),
): MemoClient {
	return {
		async listMemos() {
			const res = await transport({ method: 'GET', path: '/memos/', accept: 'application/json' })
			if (res.status !== 200) throw failed('Listing memos', res)
			let content: unknown
			try {
				content = (JSON.parse(res.text) as { content?: unknown }).content ?? []
			} catch {
				throw new DigitalPostHttpError(502, 'Memo list is not JSON')
			}
			if (!Array.isArray(content))
				throw new DigitalPostHttpError(502, 'Memo list has no content array')
			const ids: string[] = []
			const invalid: string[] = []
			for (const id of content) {
				if (isValidMemoId(id)) ids.push(id)
				else invalid.push(String(id).slice(0, 80))
			}
			return { ids, invalid }
		},
		async fetchMemo(id) {
			const res = await transport({
				method: 'GET',
				path: `/memos/${encodeURIComponent(id)}`,
				accept: 'application/xml',
			})
			if (res.status !== 200) throw failed('Fetching a memo', res)
			return res.text
		},
		async sendReceipt(id) {
			const res = await transport({
				method: 'POST',
				path: `/memos/${encodeURIComponent(id)}/receipt`,
				accept: 'application/json',
				body: { messageUUID: id, receiptStatus: 'COMPLETED', timeStamp: now().toISOString() },
			})
			if (res.status < 200 || res.status >= 300) throw failed('Sending a receipt', res)
		},
	}
}
