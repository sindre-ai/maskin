#!/usr/bin/env node
// The laptop route's guard, used by strip-images-proxy.js when MASKIN_DEVICE_ROUTE=1
// (set by llm-routing.ts only for a session that names a laptop model).
//
// A model on a person's machine can disappear (the lid closes, the tunnel drops) and can
// misbehave in small ways a hosted model rarely does. The proxy already sits between Claude Code
// and the endpoint, so it does four things here, each ending in a marker the platform reads:
//
//   unreachable   The upstream refuses the connection, closes it before a reply starts, answers
//                 for a tunnel whose machine is gone (502, 503, 504, 520 to 530), or sends no
//                 bytes at all for the silence limit (125 s, the tunnel's own). The session ends
//                 with [maskin-device:device_unreachable]. A reply that is still arriving never
//                 trips it: the clock restarts on every chunk. Nothing falls back to Claude.
//   repeated      The same valid call, with the same arguments, five times in a row (the last
//                 five tool calls in the request history, none of them answered with an error)
//                 ends the session with [maskin-device:repeated_call].
//   fake calls    A reply whose text carries tool-call syntax typed in as prose is counted, never
//                 blocked. Any one match counts, so a single narrated call is counted too (the
//                 chat rule needs three tags). The count is kept in a state file that agent-run.sh
//                 prints at the end of the session.
//
// The stop is a 400 invalid_request_error with x-should-retry: false (or, once a stream has begun,
// an error event of the same type), so Claude Code ends the turn and does not retry. Once a
// session is stopped, every later request gets the same answer.

const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')

const DEFAULT_SILENCE_MS = 125_000
const DEFAULT_REPEAT_LIMIT = 5

// Same list as FAKE_CALL in scripts/openrouter-conformance.mjs, so the replay test and the live
// count cannot disagree. A test keeps the two in step.
const FAKE_CALL = [
	/<skill_called/i,
	/<\/?(tool_call|function_call|function_calls|invoke|tool_use)\b/i,
	/\bantml:/i,
	/<\|(tool|python_tag|im_start)/i,
	/\bto=functions\./i,
	/\bfunctions\.[a-z_]+\s*\(/i,
	/\bmcp__maskin__[a-z_]+\s*[({]/i,
	/"name"\s*:\s*"(mcp__maskin__)?(get_actor|update_actor|search_objects|list_objects)"/i,
]

function isFakeCallText(text) {
	return typeof text === 'string' && FAKE_CALL.some((re) => re.test(text))
}

// A tunnel provider answers for a machine that is gone with a gateway error. That is no answer
// from the device.
function isDeviceAnswer(status) {
	if (status === 502 || status === 503 || status === 504) return false
	if (status >= 520 && status <= 530) return false
	return true
}

function readDeviceConfig(env = process.env) {
	if (env.MASKIN_DEVICE_ROUTE !== '1') return null
	const silence = Number(env.MASKIN_DEVICE_SILENCE_MS)
	const limit = Number(env.MASKIN_DEVICE_REPEAT_LIMIT)
	return {
		silenceMs: Number.isFinite(silence) && silence > 0 ? silence : DEFAULT_SILENCE_MS,
		repeatLimit: Number.isInteger(limit) && limit > 1 ? limit : DEFAULT_REPEAT_LIMIT,
		stateFile:
			env.MASKIN_DEVICE_STATE_FILE || path.join(env.TMPDIR || '/tmp', 'device-route-state.json'),
	}
}

function stableStringify(value) {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
	if (value && typeof value === 'object') {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
			.join(',')}}`
	}
	return JSON.stringify(value)
}

// The length of the run, at the end of the conversation, of identical valid tool calls.
// A call answered with an error is not valid and ends the run (the bad-argument handling owns
// that case); a call with no answer yet counts.
function trailingRepeatedCalls(messages) {
	if (!Array.isArray(messages)) return { run: 0, name: null }
	const errored = new Set()
	for (const message of messages) {
		if (message?.role !== 'user' || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			if (block?.type === 'tool_result' && block.is_error === true) errored.add(block.tool_use_id)
		}
	}
	const calls = []
	for (const message of messages) {
		if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue
			calls.push({
				name: block.name,
				key: `${block.name}${stableStringify(block.input ?? {})}`,
				valid: !errored.has(block.id),
			})
		}
	}
	const last = calls.at(-1)
	if (!last?.valid) return { run: 0, name: null }
	let run = 0
	for (let i = calls.length - 1; i >= 0; i--) {
		const call = calls[i]
		if (!call.valid || call.key !== last.key) break
		run++
	}
	return { run, name: last.name }
}

function stopBody(reason, detail) {
	return JSON.stringify({
		type: 'error',
		error: {
			type: 'invalid_request_error',
			message: `[maskin-device:${reason}] ${detail}`,
		},
	})
}

// The text of each text block of an event stream reply, and whether it held a real tool call.
// Reads only what it needs from the copy of the stream that passes through.
class ReplyReader {
	constructor() {
		this.buffer = ''
		this.text = ''
		this.toolUse = false
	}

	feed(chunk) {
		this.buffer += chunk.toString('utf8')
		let newline = this.buffer.indexOf('\n')
		while (newline !== -1) {
			const line = this.buffer.slice(0, newline).trim()
			this.buffer = this.buffer.slice(newline + 1)
			newline = this.buffer.indexOf('\n')
			if (!line.startsWith('data:')) continue
			try {
				const event = JSON.parse(line.slice(5))
				if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
					this.toolUse = true
				}
				if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
					this.text += event.delta.text ?? ''
				}
			} catch {
				// Not an event the reader needs.
			}
		}
	}
}

function createDeviceGuard(config, { log = console.log, now = () => Date.now() } = {}) {
	const state = { fakeCalls: 0, stopped: null }

	function writeState() {
		try {
			const tmp = `${config.stateFile}.${process.pid}.tmp`
			fs.writeFileSync(tmp, JSON.stringify({ fake_calls: state.fakeCalls, stopped: state.stopped }))
			fs.renameSync(tmp, config.stateFile)
		} catch (err) {
			log(`device-guard: could not write state: ${err.message}`)
		}
	}
	writeState()

	function stop(reason, detail) {
		if (!state.stopped) {
			state.stopped = reason
			log(`[maskin-device] stopped=${reason} ${detail}`)
			writeState()
		}
		return state.stopped
	}

	function countReply(reader) {
		if (isFakeCallText(reader.text)) {
			state.fakeCalls++
			log(`[maskin-device] fake_calls=${state.fakeCalls}`)
			writeState()
		}
	}

	// Called with the parsed request body before it is forwarded. Returns the reason the request
	// must not go on, or null.
	function checkRequest(payload) {
		if (state.stopped) return state.stopped
		const { run, name } = trailingRepeatedCalls(payload?.messages)
		if (run >= config.repeatLimit) {
			return stop(
				'repeated_call',
				`the same call to ${name} was made ${run} times in a row with the same arguments`,
			)
		}
		return null
	}

	function answerStopped(res, reason) {
		const detail =
			reason === 'device_unreachable'
				? 'The machine did not answer. The session was stopped and not moved to Claude.'
				: 'The same call was made five times in a row. The session was stopped.'
		if (res.headersSent) {
			res.write(`event: error\ndata: ${stopBody(reason, detail)}\n\n`)
			res.end()
			return
		}
		res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' })
		res.end(stopBody(reason, detail))
	}

	// Forwards one request to the laptop endpoint with the silence clock.
	function forward(req, res, bytes, options, target) {
		const lib = target.protocol === 'https:' ? https : http
		const reader = new ReplyReader()
		let timer = null
		let upstreamRes = null
		let done = false

		const finish = () => {
			done = true
			clearTimeout(timer)
		}
		const arm = () => {
			clearTimeout(timer)
			timer = setTimeout(() => fail(`no bytes for ${config.silenceMs} ms`), config.silenceMs)
		}
		function fail(detail) {
			if (done) return
			finish()
			upstream.destroy()
			upstreamRes?.destroy()
			stop('device_unreachable', detail)
			answerStopped(res, 'device_unreachable')
		}

		const upstream = lib.request(options, (r) => {
			upstreamRes = r
			arm()
			if (!isDeviceAnswer(r.statusCode)) {
				return fail(`the tunnel answered ${r.statusCode} for a machine that is not there`)
			}
			res.writeHead(r.statusCode, r.headers)
			r.on('data', (chunk) => {
				arm()
				reader.feed(chunk)
				res.write(chunk)
			})
			r.on('end', () => {
				finish()
				countReply(reader)
				res.end()
			})
			// The connection closed or broke after the reply had begun.
			r.on('error', (err) => fail(`the connection broke mid-reply (${err.message})`))
			r.on('close', () => {
				if (!r.complete) fail('the connection closed mid-reply')
			})
		})
		arm()
		// Refused, reset or closed before any reply: no answer.
		upstream.on('error', (err) => fail(`no answer from the machine (${err.message})`))
		// The client hung up (a person stopped the turn): drop the upstream call, no failure.
		res.on('close', () => {
			if (!done && !res.writableFinished) {
				finish()
				upstream.destroy()
			}
		})
		upstream.end(bytes)
	}

	return { state, checkRequest, answerStopped, forward, stop }
}

module.exports = {
	DEFAULT_SILENCE_MS,
	DEFAULT_REPEAT_LIMIT,
	FAKE_CALL,
	isFakeCallText,
	isDeviceAnswer,
	readDeviceConfig,
	trailingRepeatedCalls,
	createDeviceGuard,
}
