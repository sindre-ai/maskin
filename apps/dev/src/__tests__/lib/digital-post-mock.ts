/**
 * A local stand-in for the Digital Post receiver API, for tests. It is NOT Digital Post: it answers
 * the three calls the client makes in the shape the receiver probe assumed, over plain http on
 * localhost. Nothing here proves how the real service behaves.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockMemo {
	id: string
	label?: string
	sender?: string
	created?: string
	files?: Array<{ name: string; mime: string; content: string | Buffer }>
	/** Raw XML, to test unreadable letters. */
	rawXml?: string
}

export function memoXml(m: MockMemo): string {
	const files = (m.files ?? [{ name: 'brev.txt', mime: 'text/plain', content: 'Hej fra Skat' }])
		.map(
			(f) =>
				`<memo:File><memo:encodingFormat>${f.mime}</memo:encodingFormat><memo:filename>${f.name}</memo:filename><memo:content>${Buffer.from(f.content).toString('base64')}</memo:content></memo:File>`,
		)
		.join('')
	return `<memo:Message xmlns:memo="urn:test"><memo:MessageHeader><memo:messageUUID>${m.id}</memo:messageUUID><memo:label>${m.label ?? 'Afgoerelse'}</memo:label><memo:Sender><memo:senderID>12345678</memo:senderID><memo:label>${m.sender ?? 'Skattestyrelsen'}</memo:label></memo:Sender></memo:MessageHeader><memo:createdDateTime>${m.created ?? '2026-12-20T10:00:00Z'}</memo:createdDateTime><memo:MessageBody>${files}</memo:MessageBody></memo:Message>`
}

export interface MockServer {
	url: string
	memos: Map<string, MockMemo>
	/** Receipts received, in order. A receipt also removes the memo, as Digital Post does. */
	receipts: string[]
	/** Every request as "METHOD path", in order. */
	calls: string[]
	/** Make the next N calls matching `match` answer with `status` before behaving normally. */
	failNext(match: RegExp, status: number, times?: number): void
	close(): Promise<void>
}

export async function startMockDigitalPost(initial: MockMemo[] = []): Promise<MockServer> {
	const memos = new Map(initial.map((m) => [m.id, m]))
	const receipts: string[] = []
	const calls: string[] = []
	const failures: Array<{ match: RegExp; status: number; left: number }> = []

	const server = http.createServer((req, res) => {
		const key = `${req.method} ${req.url}`
		calls.push(key)
		const fail = failures.find((f) => f.left > 0 && f.match.test(key))
		if (fail) {
			fail.left--
			res.writeHead(fail.status).end('nope')
			return
		}
		const path = (req.url ?? '').replace(/^\/apis\/v1/, '')
		if (req.method === 'GET' && path === '/memos/') {
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ content: [...memos.keys()] }))
			return
		}
		const receipt = path.match(/^\/memos\/([^/]+)\/receipt$/)
		if (req.method === 'POST' && receipt?.[1]) {
			const id = decodeURIComponent(receipt[1])
			if (!memos.has(id)) {
				res.writeHead(404).end()
				return
			}
			req.resume()
			req.on('end', () => {
				receipts.push(id)
				memos.delete(id)
				res.writeHead(204).end()
			})
			return
		}
		const one = path.match(/^\/memos\/([^/]+)$/)
		if (req.method === 'GET' && one?.[1]) {
			const m = memos.get(decodeURIComponent(one[1]))
			if (!m) {
				res.writeHead(404).end()
				return
			}
			res.writeHead(200, { 'Content-Type': 'application/xml' })
			res.end(m.rawXml ?? memoXml(m))
			return
		}
		res.writeHead(404).end()
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	return {
		url: `http://127.0.0.1:${port}/apis/v1`,
		memos,
		receipts,
		calls,
		failNext(match, status, times = 1) {
			failures.push({ match, status, left: times })
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
	}
}
