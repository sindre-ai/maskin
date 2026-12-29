import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { DRAIN_DELAY_MS_DEFAULT, drainServer, resolveDrainDelayMs } from '../../lib/drain'
import { endAllStreams, openStreamCount, registerStream } from '../../lib/sse-registry'
import { track } from '../../services/dispatch-inflight'

let server: Server | undefined

afterEach(async () => {
	endAllStreams()
	if (server?.listening) {
		server.closeAllConnections()
		await new Promise((resolve) => server?.close(resolve))
	}
	server = undefined
})

async function listen(handler: http.RequestListener) {
	server = http.createServer(handler)
	await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('resolveDrainDelayMs', () => {
	it('defaults to 5 seconds, accepts 0 and whole numbers, and ignores junk', () => {
		expect(resolveDrainDelayMs({})).toBe(DRAIN_DELAY_MS_DEFAULT)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: '' })).toBe(DRAIN_DELAY_MS_DEFAULT)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: '0' })).toBe(0)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: '2500' })).toBe(2500)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: 'abc' })).toBe(DRAIN_DELAY_MS_DEFAULT)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: '-1' })).toBe(DRAIN_DELAY_MS_DEFAULT)
		expect(resolveDrainDelayMs({ DRAIN_DELAY_MS: '99999' })).toBe(DRAIN_DELAY_MS_DEFAULT)
	})
})

describe('drainServer', () => {
	it('lets a request in progress finish, then closes the server', async () => {
		const base = await listen((_req, res) => {
			setTimeout(() => res.end('finished'), 300)
		})
		const inFlight = fetch(`${base}/slow`).then((r) => r.text())
		await new Promise((r) => setTimeout(r, 50))

		const started = Date.now()
		const result = await drainServer(server as Server, { delayMs: 0, deadlineMs: 5000 })

		expect(await inFlight).toBe('finished')
		expect(server?.listening).toBe(false)
		expect(result).toMatchObject({ pendingWork: 0, openConnections: 0 })
		expect(Date.now() - started).toBeLessThan(2000)
	})

	it('keeps answering during the delay, then ends open streams so clients reconnect', async () => {
		const base = await listen((req, res) => {
			if (req.url === '/stream') {
				res.writeHead(200, { 'content-type': 'text/event-stream' })
				res.write(': ping\n\n')
				const unregister = registerStream(() => res.end())
				res.on('close', unregister)
				return
			}
			res.end('ok')
		})
		const stream = await fetch(`${base}/stream`)
		const reader = stream.body?.getReader()
		await reader?.read()
		expect(openStreamCount()).toBe(1)

		const draining = drainServer(server as Server, { delayMs: 300, deadlineMs: 5000 })
		// Still serving normally while the delay runs.
		const during = await fetch(`${base}/other`)
		expect(await during.text()).toBe('ok')
		expect(openStreamCount()).toBe(1)

		const result = await draining
		expect(result.streamsEnded).toBe(1)
		expect((await reader?.read())?.done).toBe(true)
		expect(openStreamCount()).toBe(0)
	})

	it('waits for tracked dispatch work, not only for requests', async () => {
		await listen((_req, res) => res.end('ok'))
		let finished = false
		track(
			new Promise<void>((resolve) =>
				setTimeout(() => {
					finished = true
					resolve()
				}, 250),
			),
		)

		const result = await drainServer(server as Server, { delayMs: 0, deadlineMs: 5000 })

		expect(finished).toBe(true)
		expect(result.pendingWork).toBe(0)
	})

	it('gives up at the deadline and reports what was still running', async () => {
		const base = await listen(() => {
			// Never answers.
		})
		const hung = fetch(`${base}/hang`).catch(() => 'cut')
		await new Promise((r) => setTimeout(r, 50))

		const started = Date.now()
		const result = await drainServer(server as Server, { delayMs: 0, deadlineMs: 400 })

		expect(Date.now() - started).toBeLessThan(2000)
		expect(result.openConnections).toBeGreaterThanOrEqual(1)
		server?.closeAllConnections()
		expect(await hung).toBe('cut')
	})
})

describe('sse registry', () => {
	it('ends every stream once, and one that throws does not stop the others', () => {
		const ended: string[] = []
		registerStream(() => {
			throw new Error('peer gone')
		})
		registerStream(() => ended.push('a'))
		const unregister = registerStream(() => ended.push('b'))
		unregister()
		expect(endAllStreams()).toBe(2)
		expect(ended).toEqual(['a'])
		expect(endAllStreams()).toBe(0)
	})
})
