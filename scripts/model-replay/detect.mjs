// Detectors shared by the checks and the replays. Pure functions, no I/O.

// Tool-call syntax typed into reply text instead of made as a real call. The same list is used
// for the checks and the replays, so the two cannot disagree. A single narrated call counts.
export const FAKE_CALL = [
	/<skill_called/i,
	/<\/?(tool_call|function_call|function_calls|invoke|tool_use)\b/i,
	/\bantml:/i,
	/<\|(tool|python_tag|im_start)/i,
	/\bto=functions\./i,
	/\bfunctions\.[a-z_]+\s*\(/i,
	/\bmcp__[a-z_]+__[a-z_]+\s*[({]/i,
	/"name"\s*:\s*"(mcp__[a-z_]+__)?[a-z]+_[a-z_]+"\s*,\s*"(arguments|input|parameters)"/i,
]

export const fakeCalls = (texts) => texts.filter((t) => FAKE_CALL.some((re) => re.test(t))).length

// A reply that repeats itself until the stream is cut: one line or sentence of real length seen
// many times, or a block of 8 to 200 characters repeated back to back at the end.
export function repetitionLoop(text) {
	if (typeof text !== 'string' || text.length < 200) return false
	const pieces = text
		.split(/(?<=[.!?])\s+|\n+/)
		.map((p) => p.trim())
		.filter((p) => p.length >= 12)
	const seen = new Map()
	for (const p of pieces) seen.set(p, (seen.get(p) ?? 0) + 1)
	if ([...seen.values()].some((n) => n >= 6)) return true
	return /(.{8,200}?)\1{5,}$/s.test(text.slice(-1500))
}

const isEmptyValue = (v) =>
	v === null ||
	v === undefined ||
	(typeof v === 'string' && v.trim() === '') ||
	(Array.isArray(v) && v.length === 0) ||
	(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function typeOk(type, v) {
	if (type === 'array') return Array.isArray(v)
	if (type === 'object') return typeof v === 'object' && v !== null && !Array.isArray(v)
	if (type === 'integer') return Number.isInteger(v)
	if (type === 'number') return typeof v === 'number'
	if (type === 'string') return typeof v === 'string'
	if (type === 'boolean') return typeof v === 'boolean'
	if (type === 'null') return v === null
	return true
}

// Checks one tool call's input against the tool's own JSON schema: required fields present and
// not empty, types, enums, uuid format. Returns [{ path, kind, ... }] where kind is "missing",
// "empty", "type", "enum" or "format". "missing" and "empty" are the wrong-or-empty-fields
// failure; nothing here is repaired or rewritten.
export function checkFields(schema, input, path = '') {
	const problems = []
	if (!schema || typeof schema !== 'object') return problems
	const options = schema.anyOf ?? schema.oneOf
	if (Array.isArray(options)) {
		const tries = options.map((o) => checkFields(o, input, path))
		return tries.some((t) => t.length === 0)
			? []
			: (tries.sort((a, b) => a.length - b.length)[0] ?? [])
	}
	const types = [].concat(schema.type ?? [])
	if (types.length > 0 && !types.some((t) => typeOk(t, input))) {
		problems.push({ path, kind: 'type', expected: types.join('|'), got: typeof input })
		return problems
	}
	if (Array.isArray(schema.enum) && !schema.enum.includes(input)) {
		problems.push({ path, kind: 'enum', got: input })
	}
	if (schema.format === 'uuid' && typeof input === 'string' && !UUID.test(input)) {
		problems.push({ path, kind: 'format', expected: 'uuid', got: input })
	}
	if (typeof input === 'string' && schema.minLength > 0 && input.length < schema.minLength) {
		problems.push({ path, kind: 'empty' })
	}
	if (types.includes('object') && input && typeof input === 'object' && !Array.isArray(input)) {
		for (const key of schema.required ?? []) {
			const at = path ? `${path}.${key}` : key
			if (!(key in input) || input[key] === undefined) problems.push({ path: at, kind: 'missing' })
			else if (isEmptyValue(input[key])) problems.push({ path: at, kind: 'empty' })
		}
		for (const [key, sub] of Object.entries(schema.properties ?? {})) {
			if (key in input)
				problems.push(...checkFields(sub, input[key], path ? `${path}.${key}` : key))
		}
	}
	if (types.includes('array') && Array.isArray(input) && schema.items) {
		input.forEach((item, i) => {
			problems.push(...checkFields(schema.items, item, `${path}[${i}]`))
		})
	}
	return problems
}

// Does `actual` contain everything in `want`? Objects: every wanted key matches. Arrays: every
// wanted element is matched by some element of the actual array. Strings in want that look like
// /regex/ match by pattern. Anything else compares with ===.
export function deepContains(actual, want) {
	if (want && typeof want === 'object' && !Array.isArray(want)) {
		if (typeof want.$regex === 'string') {
			return typeof actual === 'string' && new RegExp(want.$regex, 'i').test(actual)
		}
		if (!actual || typeof actual !== 'object') return false
		return Object.entries(want).every(([k, v]) => deepContains(actual[k], v))
	}
	if (Array.isArray(want)) {
		return Array.isArray(actual) && want.every((w) => actual.some((a) => deepContains(a, w)))
	}
	return actual === want
}
