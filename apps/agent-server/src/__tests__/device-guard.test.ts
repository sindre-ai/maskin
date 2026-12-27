import { mkdtempSync, readFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type Block = Record<string, unknown>
type Message = { role: string; content: Block[] | string }

const require = createRequire(import.meta.url)
const { FAKE_CALL, isFakeCallText, isDeviceAnswer, readDeviceConfig, trailingRepeatedCalls } =
	require('../../../../docker/agent-base/device-guard.js') as {
		FAKE_CALL: RegExp[]
		isFakeCallText: (text: string) => boolean
		isDeviceAnswer: (status: number) => boolean
		readDeviceConfig: (env: Record<string, string>) => {
			silenceMs: number
			repeatLimit: number
			stateFile: string
		} | null
		trailingRepeatedCalls: (messages: Message[]) => { run: number; name: string | null }
	}
const { createProxyServer } = require('../../../../docker/agent-base/strip-images-proxy.js') as {
	createProxyServer: (
		upstream: string,
		prefs?: null,
		ttft?: { timeoutMs: number; attemptsPerProvider: number },
		toolLoader?: boolean,
		device?: unknown,
	) => Server
}

const call = (id: string, name: string, input: unknown): Message => ({
	role: 'assistant',
	content: [{ type: 'tool_use', id, name, input }],
})
const answer = (id: string, isError = false): Message => ({
	role: 'user',
	content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError }],
})

describe('readDeviceConfig', () => {
	it('is off unless the route sets it, and reads the limits', () => {
		expect(readDeviceConfig({})).toBeNull()
		expect(readDeviceConfig({ MASKIN_DEVICE_ROUTE: '1' })).toMatchObject({
			silenceMs: 125_000,
			repeatLimit: 5,
		})
		expect(
			readDeviceConfig({
				MASKIN_DEVICE_ROUTE: '1',
				MASKIN_DEVICE_SILENCE_MS: '300',
				MASKIN_DEVICE_REPEAT_LIMIT: '3',
			}),
		).toMatchObject({ silenceMs: 300, repeatLimit: 3 })
	})
})

describe('isDeviceAnswer', () => {
	it('does not count a gateway answering for a machine that is gone', () => {
		expect([200, 400, 401, 404].every(isDeviceAnswer)).toBe(true)
		expect([502, 503, 504, 520, 530].some(isDeviceAnswer)).toBe(false)
	})
})

describe('trailingRepeatedCalls', () => {
	const get = (n: number): Message[] =>
		Array.from({ length: n }, (_, i) => [
			call(`t${i}`, 'mcp__maskin__get_objects', { ids: ['a'], include: [] }),
			answer(`t${i}`),
		]).flat()

	it('counts identical valid calls at the end, whatever the key order of the arguments', () => {
		const messages = get(4)
		messages.push(call('t4', 'mcp__maskin__get_objects', { include: [], ids: ['a'] }))
		expect(trailingRepeatedCalls(messages)).toEqual({ run: 5, name: 'mcp__maskin__get_objects' })
	})
	it('a different call, or different arguments, breaks the run', () => {
		const messages = [...get(4), call('x', 'mcp__maskin__get_objects', { ids: ['b'], include: [] })]
		expect(trailingRepeatedCalls(messages).run).toBe(1)
	})
	it('does not count a call that was answered with an error (not a valid call)', () => {
		const messages = Array.from({ length: 6 }, (_, i) => [
			call(`e${i}`, 'x', {}),
			answer(`e${i}`, true),
		]).flat()
		expect(trailingRepeatedCalls(messages).run).toBe(0)
	})
	it('is zero for no calls', () => {
		expect(trailingRepeatedCalls([{ role: 'user', content: 'hi' }])).toEqual({ run: 0, name: null })
	})
})

describe('fake-call patterns', () => {
	it('counts a single tag or one bare narrated call, not only three', () => {
		expect(isFakeCallText('Let me check. <tool_call name="get_actor">')).toBe(true)
		expect(isFakeCallText('I called mcp__maskin__get_actor({"id": "x"}) and it worked.')).toBe(true)
		expect(isFakeCallText('functions.search_objects(q="a")')).toBe(true)
	})
	it('leaves plain prose alone', () => {
		expect(isFakeCallText('Done. I updated the task and left a comment.')).toBe(false)
	})
	it('is the same list the replay script uses', () => {
		const script = readFileSync(
			new URL('../../../../scripts/openrouter-conformance.mjs', import.meta.url),
			'utf8',
		)
		for (const re of FAKE_CALL) expect(script).toContain(re.toString())
	})
})

describe('laptop guard over HTTP', () => {
	const open: Server[] = []
	afterEach(() => {
		for (const s of open.splice(0)) s.close()
	})

	function listen(server: Server): Promise<string> {
		open.push(server)
		return new Promise((resolve) =>
			server.listen(0, '127.0.0.1', () =>
				resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
			),
		)
	}

	async function proxyTo(
		upstream: (req: IncomingMessage, res: ServerResponse) => void,
		env: Record<string, string> = {},
	) {
		const url = await listen(createServer(upstream))
		const dir = mkdtempSync(join(tmpdir(), 'device-guard-'))
		const stateFile = join(dir, 'state.json')
		const config = readDeviceConfig({
			MASKIN_DEVICE_ROUTE: '1',
			MASKIN_DEVICE_STATE_FILE: stateFile,
			MASKIN_DEVICE_SILENCE_MS: '300',
			...env,
		})
		const proxy = createProxyServer(
			url,
			null,
			{ timeoutMs: 0, attemptsPerProvider: 0 },
			false,
			config,
		)
		const base = await listen(proxy)
		const state = () =>
			JSON.parse(readFileSync(stateFile, 'utf8')) as { fake_calls: number; stopped: string | null }
		const post = (messages: Message[] = [{ role: 'user', content: 'hi' }]) =>
			fetch(`${base}/v1/messages`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ model: 'm', stream: true, messages }),
			})
		return { post, state }
	}

	const sse = (events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
	const textReply = (text: string) =>
		sse([
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
			{ type: 'message_stop' },
		])

	it('passes a normal reply straight through and counts no fake call', async () => {
		const { post, state } = await proxyTo((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			res.end(textReply('All done.'))
		})
		const res = await post()
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('All done.')
		expect(state()).toEqual({ fake_calls: 0, stopped: null })
	})

	it('ends the session with its own marker when nothing is listening', async () => {
		const dead = createServer()
		const url = await new Promise<string>((resolve) =>
			dead.listen(0, '127.0.0.1', () =>
				resolve(`http://127.0.0.1:${(dead.address() as AddressInfo).port}`),
			),
		)
		await new Promise((r) => dead.close(r))
		const dir = mkdtempSync(join(tmpdir(), 'device-guard-'))
		const config = readDeviceConfig({
			MASKIN_DEVICE_ROUTE: '1',
			MASKIN_DEVICE_STATE_FILE: join(dir, 's.json'),
		})
		const base = await listen(
			createProxyServer(url, null, { timeoutMs: 0, attemptsPerProvider: 0 }, false, config),
		)
		const res = await fetch(`${base}/v1/messages`, {
			method: 'POST',
			body: '{"stream":true,"messages":[]}',
		})
		expect(res.status).toBe(400)
		expect(res.headers.get('x-should-retry')).toBe('false')
		expect(await res.text()).toContain('[maskin-device:device_unreachable]')
		expect(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).stopped).toBe('device_unreachable')
	})

	it('ends the session when the connection closes before a reply starts', async () => {
		const { post, state } = await proxyTo((req) => req.socket.destroy())
		const res = await post()
		expect(res.status).toBe(400)
		expect(await res.text()).toContain('[maskin-device:device_unreachable]')
		expect(state().stopped).toBe('device_unreachable')
	})

	it('ends the session when a tunnel answers 530 for a sleeping machine', async () => {
		const { post, state } = await proxyTo((_req, res) => {
			res.writeHead(530).end('origin down')
		})
		expect((await post()).status).toBe(400)
		expect(state().stopped).toBe('device_unreachable')
	})

	it('ends the session when no bytes arrive for the silence limit', async () => {
		const { post, state } = await proxyTo(() => {
			// Accepts the request and says nothing.
		})
		const res = await post()
		expect(res.status).toBe(400)
		expect(await res.text()).toContain('[maskin-device:device_unreachable]')
		expect(state().stopped).toBe('device_unreachable')
	})

	it('does not end a slow reply that is still arriving, however long it takes in all', async () => {
		const { post, state } = await proxyTo((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			let n = 0
			const timer = setInterval(() => {
				// 8 chunks 100 ms apart: 800 ms in all, well past the 300 ms silence limit.
				res.write(`data: ${JSON.stringify({ type: 'ping', n })}\n\n`)
				if (++n === 8) {
					clearInterval(timer)
					res.end(textReply('Slow but here.'))
				}
			}, 100)
		})
		const res = await post()
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('Slow but here.')
		expect(state().stopped).toBeNull()
	})

	it('ends a stream that goes silent after it began, with an error event of the same kind', async () => {
		const { post, state } = await proxyTo((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			res.write(textReply('Half a reply'))
		})
		const body = await (await post()).text()
		expect(body).toContain('Half a reply')
		expect(body).toContain('event: error')
		expect(body).toContain('[maskin-device:device_unreachable]')
		expect(state().stopped).toBe('device_unreachable')
	})

	it('stops the session on the fifth identical valid call, and every request after it', async () => {
		let reached = 0
		const { post, state } = await proxyTo((_req, res) => {
			reached++
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			res.end(textReply('ok'))
		})
		const same = (n: number): Message[] =>
			Array.from({ length: n }, (_, i) => [
				call(`t${i}`, 'mcp__maskin__list_actors', { q: 'a' }),
				answer(`t${i}`),
			]).flat()
		expect((await post(same(4))).status).toBe(200)
		const stopped = await post(same(5))
		expect(stopped.status).toBe(400)
		expect(await stopped.text()).toContain('[maskin-device:repeated_call]')
		const reachedBefore = reached
		expect((await post()).status).toBe(400)
		expect(reached).toBe(reachedBefore)
		expect(state().stopped).toBe('repeated_call')
	})

	it('counts a fake tool call and still passes the reply on, never blocks', async () => {
		const { post, state } = await proxyTo((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			res.end(textReply('I checked it. <tool_call name="get_actor">{"id":"x"}</tool_call>'))
		})
		const res = await post()
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('tool_call')
		expect(state()).toEqual({ fake_calls: 1, stopped: null })
	})

	it('leaves requests that are not messages calls alone', async () => {
		const { state } = await proxyTo((_req, res) => res.writeHead(200).end('{"data":[]}'))
		expect(state().stopped).toBeNull()
	})
})
