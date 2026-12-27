#!/usr/bin/env node
// Repair of bad tool arguments from open models, before the agent runs the call.
//
// Open models fail in small ways: the arguments arrive as a string where the
// tool wants an object, a number comes as "10", a lone value where a list is
// wanted, or the JSON is cut off. Three steps, in this order, per tool call:
//
//   1. Rescue truncated JSON (close what is open). Read tools only, and only
//      when the stream ended normally. A dropped stream lacks every key not yet
//      streamed, and a write tool's truncated string closes cleanly but shorter,
//      which no schema check can see, so a write tool skips this step.
//   2. Repair against the tool's own schema, each only when unambiguous and
//      otherwise left as sent: a string that should be an object or array, a
//      number or true or false written as a string, a lone value that should be
//      a one-item list, an empty argument that becomes an empty object.
//   3. If the result is still not valid against the schema, revert to the
//      original and give the model an error that names the bad or missing field
//      and the shape to resend, at most maxRetries retries per call.
//
// Never silent: every repair comes back as a record with the arguments before
// and after, and the proxy logs it. A rescued call that lacks a required field
// is reverted, not repaired.
//
// Two halves in one file, so the image copies one script:
//
//   repairToolInput(...)      pure, used by the tests and the replay script.
//   createRepairStream(...)   a Transform over the model's SSE reply, used by
//                             strip-images-proxy.js when MASKIN_TOOL_REPAIR=1.
//                             It holds the reply from the first tool call to the
//                             end of the message, repairs each call's arguments
//                             and releases it. A reply with no tool call passes
//                             through as it arrives.
//   applyRevertErrors(...)    used by the proxy on the next request: swaps the
//                             error the agent returned for a reverted call with
//                             the one that names the field and the shape.

const { Transform } = require('node:stream')
const { StringDecoder } = require('node:string_decoder')

const DEFAULT_MAX_RETRIES = 3
const MAX_RESCUE_BYTES = 1024 * 1024
const MAX_COMMA_CUTS = 50
const MAX_LOGGED_CHARS = 2000

const READ_NAME =
	/^(get|list|search|read|query|find|fetch|describe|count|show|view|lookup|traverse)_/
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'load_tool'])

// Only a tool known to read is rescued. Anything else is treated as a write, so
// an unknown name never has its truncated arguments closed.
function isReadTool(name) {
	const tool = String(name ?? '')
	if (READ_TOOLS.has(tool)) return true
	const last = tool.includes('__') ? tool.slice(tool.lastIndexOf('__') + 2) : tool
	return READ_NAME.test(last)
}

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clip(text) {
	const s = String(text)
	return s.length > MAX_LOGGED_CHARS ? `${s.slice(0, MAX_LOGGED_CHARS)}…` : s
}

// ---------------------------------------------------------------- step 1

function closersFor(stack) {
	let out = ''
	for (let i = stack.length - 1; i >= 0; i--) out += stack[i] === '{' ? '}' : ']'
	return out
}

function tryParse(text) {
	try {
		return { ok: true, value: JSON.parse(text) }
	} catch {
		return { ok: false }
	}
}

// Closes what a cut-off JSON text leaves open. Tries the plain close first, then
// drops the last member (cut at an earlier comma) until something parses. The
// result may lack keys; the schema check in step 3 catches a missing required one.
function rescueTruncatedJson(text) {
	if (typeof text !== 'string' || text.length === 0 || text.length > MAX_RESCUE_BYTES) return null
	const stack = []
	const commas = []
	let inString = false
	let escaped = false
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		if (inString) {
			if (escaped) escaped = false
			else if (ch === '\\') escaped = true
			else if (ch === '"') inString = false
			continue
		}
		if (ch === '"') inString = true
		else if (ch === '{' || ch === '[') stack.push(ch)
		else if (ch === '}' || ch === ']') stack.pop()
		else if (ch === ',') commas.push({ at: i, stack: stack.slice() })
	}
	let head = text.trimEnd()
	if (inString && escaped) head = head.slice(0, -1)
	const plain = head + (inString ? '"' : '') + closersFor(stack)
	const direct = tryParse(plain)
	if (direct.ok) return { text: plain, value: direct.value }
	for (const comma of commas.slice(-MAX_COMMA_CUTS).reverse()) {
		const candidate = text.slice(0, comma.at) + closersFor(comma.stack)
		const parsed = tryParse(candidate)
		if (parsed.ok) return { text: candidate, value: parsed.value }
	}
	return null
}

// ---------------------------------------------------------------- step 2

function typeOf(value) {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	return typeof value
}

function matchesType(value, type) {
	if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
	if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
	if (type === 'object') return isPlainObject(value)
	return typeOf(value) === type
}

// Problems of a value against a schema (the subset tools use: type, properties,
// required, items, enum). A node with anyOf, oneOf, allOf or a list of types is
// not judged, so a union is never flagged as wrong.
function validate(value, schema, path = '') {
	if (!isPlainObject(schema)) return []
	if (schema.anyOf || schema.oneOf || schema.allOf) return []
	const type = schema.type
	const problems = []
	const here = path || '(arguments)'
	if (typeof type === 'string' && !matchesType(value, type)) {
		problems.push({ path: here, kind: 'type', expected: type, actual: typeOf(value) })
		return problems
	}
	if (
		Array.isArray(schema.enum) &&
		!schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))
	) {
		problems.push({
			path: here,
			kind: 'enum',
			expected: schema.enum.join(' | '),
			actual: clip(JSON.stringify(value)),
		})
	}
	if (isPlainObject(value)) {
		for (const key of Array.isArray(schema.required) ? schema.required : []) {
			if (!(key in value) || value[key] === undefined) {
				problems.push({ path: path ? `${path}.${key}` : key, kind: 'missing', expected: 'a value' })
			}
		}
		const props = isPlainObject(schema.properties) ? schema.properties : {}
		for (const [key, sub] of Object.entries(props)) {
			if (key in value) problems.push(...validate(value[key], sub, path ? `${path}.${key}` : key))
		}
	}
	if (Array.isArray(value) && isPlainObject(schema.items)) {
		value.forEach((item, i) => problems.push(...validate(item, schema.items, `${path}[${i}]`)))
	}
	return problems
}

const PLAIN_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/

// One value coerced toward its schema node. Records each change in `repairs`.
// Returns the value unchanged when it already fits or when the fix is ambiguous.
function coerce(value, schema, path, repairs) {
	if (!isPlainObject(schema) || schema.anyOf || schema.oneOf || schema.allOf) return value
	const type = schema.type
	if (typeof type !== 'string') return value
	// Right container type: only its children can need a fix.
	if (matchesType(value, type)) return descend(value, schema, path, repairs)
	const note = (kind, after) => {
		repairs.push({ step: 'schema', kind, path: path || '(arguments)', before: value, after })
		return after
	}
	if (type === 'object' && typeof value === 'string') {
		const parsed = tryParse(value)
		if (parsed.ok && isPlainObject(parsed.value)) {
			return descend(note('string_to_object', parsed.value), schema, path, repairs)
		}
		return value
	}
	if (type === 'array') {
		if (typeof value === 'string') {
			const parsed = tryParse(value)
			if (parsed.ok && Array.isArray(parsed.value)) {
				return descend(note('string_to_array', parsed.value), schema, path, repairs)
			}
		}
		// A lone value for a list, only when the item schema names a type and the
		// value fits it, so a stray string is never wrapped on a guess.
		const items = schema.items
		if (!Array.isArray(value) && isPlainObject(items) && typeof items.type === 'string') {
			const inner = []
			const fitted = coerce(value, items, `${path}[0]`, inner)
			if (validate(fitted, items, `${path}[0]`).length === 0 && matchesType(fitted, items.type)) {
				const wrapped = note('lone_value_to_list', [fitted])
				repairs.push(...inner)
				return wrapped
			}
		}
		return value
	}
	if ((type === 'number' || type === 'integer') && typeof value === 'string') {
		const text = value.trim()
		if (PLAIN_NUMBER.test(text)) {
			const n = Number(text)
			if (type === 'number' || Number.isInteger(n)) return note('string_to_number', n)
		}
		return value
	}
	if (type === 'boolean' && typeof value === 'string') {
		if (value === 'true') return note('string_to_boolean', true)
		if (value === 'false') return note('string_to_boolean', false)
	}
	return value
}

// Goes into the children of a value that already has the right container type.
function descend(value, schema, path, repairs) {
	if (isPlainObject(value) && isPlainObject(schema.properties)) {
		let out = value
		for (const [key, sub] of Object.entries(schema.properties)) {
			if (!(key in value)) continue
			const next = coerce(value[key], sub, path ? `${path}.${key}` : key, repairs)
			if (next !== value[key]) {
				if (out === value) out = { ...value }
				out[key] = next
			}
		}
		return out
	}
	if (Array.isArray(value) && isPlainObject(schema.items)) {
		let out = value
		value.forEach((item, i) => {
			const next = coerce(item, schema.items, `${path}[${i}]`, repairs)
			if (next !== item) {
				if (out === value) out = value.slice()
				out[i] = next
			}
		})
		return out
	}
	return value
}

// ---------------------------------------------------------------- step 3

function describeSchema(schema, depth = 0) {
	if (!isPlainObject(schema)) return 'any'
	if (schema.anyOf || schema.oneOf) return 'one of several shapes'
	if (Array.isArray(schema.enum)) return schema.enum.map((e) => JSON.stringify(e)).join(' | ')
	if (schema.type === 'object') {
		const props = isPlainObject(schema.properties) ? schema.properties : {}
		const required = new Set(Array.isArray(schema.required) ? schema.required : [])
		if (depth >= 2) return 'object'
		const parts = Object.entries(props)
			.slice(0, 12)
			.map(([k, v]) => `"${k}"${required.has(k) ? '' : '?'}: ${describeSchema(v, depth + 1)}`)
		return `{ ${parts.join(', ')} }`
	}
	if (schema.type === 'array') return `[ ${describeSchema(schema.items, depth + 1)} ]`
	return Array.isArray(schema.type) ? schema.type.join(' | ') : String(schema.type ?? 'any')
}

function describeProblem(p) {
	if (p.kind === 'missing') return `"${p.path}" is missing`
	if (p.kind === 'enum') return `"${p.path}" must be one of ${p.expected}, not ${p.actual}`
	return `"${p.path}" must be ${p.expected} but was ${p.actual}`
}

function buildRetryError({ name, problems, schema, attempt, maxRetries }) {
	if (attempt > maxRetries) {
		return `Stop. "${name}" has failed ${attempt} times in a row with invalid arguments and was not run. Do not call it again with these arguments. Tell the person what you could not do.`
	}
	const list = problems.slice(0, 5).map(describeProblem).join('; ')
	return `"${name}" was not run because its arguments are invalid: ${list}. Resend the call with arguments shaped like ${describeSchema(schema)}. Retry ${attempt} of ${maxRetries}.`
}

// ---------------------------------------------------------------- the three steps

// Repairs one call's arguments. `rawJson` is the argument text as streamed, or
// `input` the already parsed arguments. Returns:
//   { status: 'ok' | 'repaired' | 'reverted', input, json, repairs, problems, before, after }
// 'ok' means the call was valid as sent. 'reverted' returns the original as sent
// (json is rawJson untouched) and the problems that name the bad fields.
function repairToolInput({
	name,
	rawJson,
	input,
	schema,
	streamEndedNormally = false,
	readOnly,
} = {}) {
	const read = readOnly ?? isReadTool(name)
	const original = rawJson !== undefined ? String(rawJson) : JSON.stringify(input ?? {})
	const repairs = []
	let value
	const parsed = original.trim() === '' ? { ok: true, value: {} } : tryParse(original)
	if (original.trim() === '') {
		// An empty argument becomes an empty object. If the tool needs a field, step 3 reverts it.
		repairs.push({
			step: 'schema',
			kind: 'empty_to_object',
			path: '(arguments)',
			before: original,
			after: {},
		})
		value = {}
	} else if (parsed.ok) {
		value = parsed.value
	} else {
		// Step 1: rescue, read tools only, only when the stream ended normally.
		const rescued = read && streamEndedNormally ? rescueTruncatedJson(original) : null
		if (!rescued) {
			return {
				status: 'reverted',
				input: undefined,
				json: original,
				repairs: [],
				problems: [
					{
						path: '(arguments)',
						kind: 'type',
						expected: 'valid JSON',
						actual: 'cut off or malformed',
					},
				],
				before: original,
				after: original,
			}
		}
		repairs.push({
			step: 'rescue',
			kind: 'truncated_json',
			path: '(arguments)',
			before: original,
			after: rescued.text,
		})
		value = rescued.value
	}
	// Step 2: against the tool's own schema.
	const fitted = isPlainObject(schema) ? coerce(value, schema, '', repairs) : value
	// Step 3: still invalid means revert, whatever was repaired on the way.
	const problems = isPlainObject(schema) ? validate(fitted, schema) : []
	if (problems.length > 0) {
		return {
			status: 'reverted',
			input: undefined,
			json: original,
			repairs: [],
			problems,
			before: original,
			after: original,
		}
	}
	if (repairs.length === 0) {
		return {
			status: 'ok',
			input: fitted,
			json: original,
			repairs: [],
			problems: [],
			before: original,
			after: original,
		}
	}
	const json = JSON.stringify(fitted)
	return {
		status: 'repaired',
		input: fitted,
		json,
		repairs,
		problems: [],
		before: original,
		after: json,
	}
}

// ---------------------------------------------------------------- state across a session

// Consecutive failures per tool and the calls waiting for an error rewrite. Kept
// in the proxy process, which lives as long as the session.
function createRepairState() {
	return { failures: new Map(), pending: new Map() }
}

function recordOutcome(state, toolUseId, name, result, schema, maxRetries) {
	if (result.status !== 'reverted') {
		state.failures.delete(name)
		return null
	}
	const attempt = (state.failures.get(name) ?? 0) + 1
	state.failures.set(name, attempt)
	const message = buildRetryError({ name, problems: result.problems, schema, attempt, maxRetries })
	state.pending.set(toolUseId, { name, message, attempt })
	return { attempt, message }
}

// Swaps the error the agent returned for a reverted call with the one that names
// the bad field and the shape. A call that ran fine after all just leaves the list.
function applyRevertErrors(payload, state) {
	if (!state || state.pending.size === 0 || !payload || !Array.isArray(payload.messages)) {
		return { payload, count: 0 }
	}
	let count = 0
	const messages = payload.messages.map((message) => {
		if (!message || !Array.isArray(message.content)) return message
		let changed = false
		const content = message.content.map((block) => {
			if (!block || block.type !== 'tool_result' || !state.pending.has(block.tool_use_id))
				return block
			const entry = state.pending.get(block.tool_use_id)
			state.pending.delete(block.tool_use_id)
			if (!block.is_error) return block
			changed = true
			count++
			return { ...block, content: [{ type: 'text', text: entry.message }] }
		})
		return changed ? { ...message, content } : message
	})
	return count === 0 ? { payload, count: 0 } : { payload: { ...payload, messages }, count }
}

// ---------------------------------------------------------------- the reply stream

const EVENT_BOUNDARY = /\r?\n\r?\n/
const NORMAL_STOPS = new Set(['tool_use', 'end_turn', 'stop_sequence'])

function parseEvent(raw) {
	let type = null
	const dataLines = []
	for (const line of raw.split(/\r?\n/)) {
		if (line.startsWith('event:')) type = line.slice(6).trim()
		else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
	}
	let data = null
	if (dataLines.length) {
		try {
			data = JSON.parse(dataLines.join('\n'))
		} catch {
			data = null
		}
	}
	return { raw, type: data?.type ?? type, data }
}

function formatEvent(type, data) {
	return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
}

// A Transform over the model's SSE reply. Events pass straight through until the
// first tool call starts; from there the rest of the message is held and, at the
// end of the message, each call's arguments are repaired. If the stream ends
// without message_stop the held events go out as they were: a dropped stream is
// never repaired.
//   schemas    Map or object: tool name -> input_schema, from the request
//   state      createRepairState()
//   onRecord   called once per call that was repaired or reverted
function createRepairStream({
	schemas,
	state,
	maxRetries = DEFAULT_MAX_RETRIES,
	onRecord = () => {},
}) {
	const lookup = (name) => (schemas instanceof Map ? schemas.get(name) : schemas?.[name])
	const decoder = new StringDecoder('utf8')
	let buffer = ''
	let holding = false
	let held = []

	const finish = (stream, ended) => {
		const events = held
		held = []
		holding = false
		stream.push(ended ? rewrite(events) : events.map((e) => e.raw.concat('\n\n')).join(''))
	}

	function rewrite(events) {
		const tools = new Map() // index -> { id, name, deltas: [event indexes], json: string, hasDelta }
		let stopReason = null
		let sawStop = false
		events.forEach((ev, i) => {
			const d = ev.data
			if (!d) return
			if (ev.type === 'content_block_start' && d.content_block?.type === 'tool_use') {
				tools.set(d.index, {
					id: d.content_block.id,
					name: d.content_block.name,
					start: d.content_block,
					deltas: [],
					json: '',
				})
			} else if (
				ev.type === 'content_block_delta' &&
				d.delta?.type === 'input_json_delta' &&
				tools.has(d.index)
			) {
				const t = tools.get(d.index)
				t.deltas.push(i)
				t.json += d.delta.partial_json ?? ''
			} else if (ev.type === 'message_delta') {
				stopReason = d.delta?.stop_reason ?? stopReason
			} else if (ev.type === 'message_stop') {
				sawStop = true
			}
		})
		const normal = sawStop && NORMAL_STOPS.has(stopReason)
		const replaced = new Map() // event index -> replacement text
		const dropped = new Set()
		for (const [index, t] of tools) {
			const schema = lookup(t.name)
			const startInput = t.start.input
			// No delta at all: the arguments sit in the start event (or there are none, which is {}).
			const rawJson =
				t.deltas.length === 0 ? JSON.stringify(isPlainObject(startInput) ? startInput : {}) : t.json
			let result
			try {
				result = repairToolInput({ name: t.name, rawJson, schema, streamEndedNormally: normal })
			} catch (err) {
				onRecord({ tool: t.name, id: t.id, action: 'error', error: String(err.message ?? err) })
				continue
			}
			const outcome = recordOutcome(state, t.id, t.name, result, schema, maxRetries)
			if (result.status === 'ok') continue
			onRecord({
				tool: t.name,
				id: t.id,
				action: result.status,
				steps: result.repairs.map((r) => ({ step: r.step, kind: r.kind, path: r.path })),
				problems: result.problems,
				before: clip(result.before),
				after: clip(result.after),
				attempt: outcome?.attempt,
			})
			if (result.status === 'repaired') {
				// One delta with the repaired text where the first one was; the rest go.
				const [first, ...rest] = t.deltas
				if (first === undefined) {
					const startIdx = events.findIndex(
						(e) => e.type === 'content_block_start' && e.data?.index === index,
					)
					replaced.set(
						startIdx,
						formatEvent('content_block_start', {
							...events[startIdx].data,
							content_block: { ...t.start, input: {} },
						}),
					)
					replaced.set(
						startIdx + 0.5,
						formatEvent('content_block_delta', {
							type: 'content_block_delta',
							index,
							delta: { type: 'input_json_delta', partial_json: result.json },
						}),
					)
				} else {
					replaced.set(
						first,
						formatEvent('content_block_delta', {
							type: 'content_block_delta',
							index,
							delta: { type: 'input_json_delta', partial_json: result.json },
						}),
					)
					for (const i of rest) dropped.add(i)
				}
			}
		}
		let out = ''
		events.forEach((ev, i) => {
			if (dropped.has(i)) return
			out += replaced.has(i) ? replaced.get(i) : `${ev.raw}\n\n`
			if (replaced.has(i + 0.5)) out += replaced.get(i + 0.5)
		})
		return out
	}

	function handle(stream, raw) {
		const ev = parseEvent(raw)
		if (!holding) {
			if (ev.type === 'content_block_start' && ev.data?.content_block?.type === 'tool_use') {
				holding = true
				held.push(ev)
				return
			}
			stream.push(`${raw}\n\n`)
			return
		}
		held.push(ev)
		if (ev.type === 'message_stop') finish(stream, true)
	}

	function drain(stream, final) {
		for (;;) {
			const m = EVENT_BOUNDARY.exec(buffer)
			if (!m) break
			const raw = buffer.slice(0, m.index)
			buffer = buffer.slice(m.index + m[0].length)
			if (raw.trim() !== '') handle(stream, raw)
		}
		if (final && buffer.trim() !== '') {
			handle(stream, buffer)
			buffer = ''
		}
	}

	return new Transform({
		transform(chunk, _enc, cb) {
			try {
				buffer += decoder.write(chunk)
				drain(this, false)
				cb()
			} catch (err) {
				cb(err)
			}
		},
		flush(cb) {
			try {
				buffer += decoder.end()
				drain(this, true)
				// A stream that ended with no message_stop: what was held goes out as it came.
				if (held.length) finish(this, false)
				cb()
			} catch (err) {
				cb(err)
			}
		},
	})
}

// tool name -> input_schema, from the request the model is answering.
function schemasFromRequest(bytes) {
	try {
		const payload = JSON.parse(bytes.toString('utf8'))
		const map = new Map()
		for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
			if (tool && typeof tool.name === 'string') map.set(tool.name, tool.input_schema)
		}
		return map
	} catch {
		return new Map()
	}
}

module.exports = {
	DEFAULT_MAX_RETRIES,
	isReadTool,
	rescueTruncatedJson,
	validate,
	describeSchema,
	buildRetryError,
	repairToolInput,
	createRepairState,
	recordOutcome,
	applyRevertErrors,
	createRepairStream,
	schemasFromRequest,
}
