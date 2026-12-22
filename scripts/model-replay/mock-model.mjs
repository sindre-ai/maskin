// A scripted model server in the Anthropic message format, for testing the replay command
// without a real model. policy({ messages, tools, user, results }) returns an array of blocks:
//   { type: 'text', text } or { type: 'tool_use', name, input }.
import { createServer } from 'node:http'

export function startMockModel(policy) {
	const seen = []
	const server = createServer((req, res) => {
		const chunks = []
		req.on('data', (c) => chunks.push(c))
		req.on('end', () => {
			const url = (req.url || '').split('?')[0]
			if (url.endsWith('/count_tokens')) {
				res.writeHead(200, { 'content-type': 'application/json' })
				return res.end(JSON.stringify({ input_tokens: 100 }))
			}
			if (!url.endsWith('/v1/messages')) {
				res.writeHead(404).end()
				return
			}
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
			seen.push(body)
			const tools = (body.tools ?? []).map((t) => t.name)
			const flat = (body.messages ?? []).flatMap((m) =>
				typeof m.content === 'string'
					? [{ role: m.role, type: 'text', text: m.content }]
					: m.content.map((b) => ({ role: m.role, ...b })),
			)
			const user = flat.find((b) => b.role === 'user' && b.type === 'text')?.text ?? ''
			const results = flat.filter((b) => b.type === 'tool_result')
			const blocks = policy({ body, tools, user, results, flat }) ?? [{ type: 'text', text: 'ok' }]
			respond(res, body, blocks)
		})
	})
	return new Promise((resolve) =>
		server.listen(0, '127.0.0.1', () =>
			resolve({
				url: `http://127.0.0.1:${server.address().port}`,
				seen,
				stop: () => new Promise((r) => server.close(r)),
			}),
		),
	)
}

let counter = 0
function respond(res, body, blocks) {
	const id = `msg_${++counter}`
	const hasTool = blocks.some((b) => b.type === 'tool_use')
	const usage = { input_tokens: 10, output_tokens: 5 }
	if (!body.stream) {
		res.writeHead(200, { 'content-type': 'application/json' })
		return res.end(
			JSON.stringify({
				id,
				type: 'message',
				role: 'assistant',
				model: body.model,
				content: blocks.map((b, i) =>
					b.type === 'tool_use' ? { ...b, id: `toolu_${counter}_${i}` } : b,
				),
				stop_reason: hasTool ? 'tool_use' : 'end_turn',
				usage,
			}),
		)
	}
	res.writeHead(200, { 'content-type': 'text/event-stream' })
	const ev = (name, data) =>
		res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`)
	ev('message_start', {
		message: { id, type: 'message', role: 'assistant', model: body.model, content: [], usage },
	})
	blocks.forEach((b, index) => {
		if (b.type === 'tool_use') {
			ev('content_block_start', {
				index,
				content_block: {
					type: 'tool_use',
					id: `toolu_${counter}_${index}`,
					name: b.name,
					input: {},
				},
			})
			ev('content_block_delta', {
				index,
				delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) },
			})
		} else {
			ev('content_block_start', { index, content_block: { type: 'text', text: '' } })
			ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } })
		}
		ev('content_block_stop', { index })
	})
	ev('message_delta', {
		delta: { stop_reason: hasTool ? 'tool_use' : 'end_turn', stop_sequence: null },
		usage: { output_tokens: 5 },
	})
	ev('message_stop', {})
	res.end()
}
