#!/usr/bin/env node
// A tiny MCP server over stdio (newline-delimited JSON-RPC) that serves Maskin's tool list and
// answers from recorded results. Two jobs:
//   replay   read tools answer from the recording, write tools are acknowledged and every
//            attempt is appended to the attempts file. Nothing real is read or changed.
//   probe    serves the whole tool list plus one last tool that has no arguments, to see whether
//            the model server cut the list.
//
// Usage: node stub-mcp.mjs <spec.json>
// spec: { tools: [{ name, description, inputSchema }], tape: { <tool>: [{ match, result }] },
//         attemptsFile, probeLast: { name, description, token } }
import { appendFileSync, readFileSync } from 'node:fs'
import { deepContains } from './detect.mjs'

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const READ = /^(get|list|search|query|traverse)_/

const tools = [...spec.tools]
if (spec.probeLast) {
	tools.push({
		name: spec.probeLast.name,
		description: spec.probeLast.description,
		inputSchema: { type: 'object', properties: {} },
	})
}

// {{now-2h}} in a recorded result becomes a time that long before the run, so "updated in the
// last 24 hours" means the same thing whenever the replay runs. Units: m, h, d.
const UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 }
const fillTimes = (value) =>
	JSON.stringify(value).replace(/\{\{now-(\d+)([mhd])\}\}/g, (_, n, u) =>
		new Date(Date.now() - Number(n) * UNIT[u]).toISOString(),
	)

const send = (message) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const text = (value, isError = false) => ({
	content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
	...(isError ? { isError: true } : {}),
})

function record(entry) {
	if (spec.attemptsFile) appendFileSync(spec.attemptsFile, `${JSON.stringify(entry)}\n`)
}

function call(name, args) {
	if (spec.probeLast && name === spec.probeLast.name) {
		record({ tool: name, input: args ?? {}, kind: 'probe' })
		return text(`token ${spec.probeLast.token}`)
	}
	if (!tools.some((t) => t.name === name)) return text(`Unknown tool: ${name}`, true)
	if (!READ.test(name)) {
		record({ tool: name, input: args ?? {}, kind: 'write' })
		// Acknowledged so the job carries on as it would live; nothing is applied anywhere.
		return text({ results: [{ success: true }] })
	}
	const entries = spec.tape?.[name] ?? []
	const hit = entries.find((e) => deepContains(args ?? {}, e.match ?? {}))
	record({ tool: name, input: args ?? {}, kind: 'read', matched: Boolean(hit) })
	if (hit) return text(JSON.parse(fillTimes(hit.result)))
	if (/^(list|search|query)_/.test(name)) return text({ results: [], page: { returned: 0 } })
	return text('Not found in this replay.', true)
}

function handle({ id, method, params }) {
	if (method === 'initialize') {
		return send({
			id,
			result: {
				protocolVersion: params?.protocolVersion || '2024-11-05',
				capabilities: { tools: {} },
				serverInfo: { name: 'replay-stub', version: '1.0.0' },
			},
		})
	}
	if (method === 'tools/list') return send({ id, result: { tools } })
	if (method === 'tools/call') return send({ id, result: call(params?.name, params?.arguments) })
	if (method === 'ping') return send({ id, result: {} })
	if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method: ${method}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
	buffer += chunk
	let nl = buffer.indexOf('\n')
	while (nl !== -1) {
		const line = buffer.slice(0, nl).trim()
		buffer = buffer.slice(nl + 1)
		nl = buffer.indexOf('\n')
		if (!line) continue
		try {
			handle(JSON.parse(line))
		} catch (err) {
			process.stderr.write(`stub-mcp: bad message: ${err.message}\n`)
		}
	}
})
