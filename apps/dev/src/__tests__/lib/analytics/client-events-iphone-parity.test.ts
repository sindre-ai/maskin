import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
	EVENT_PROPERTIES,
	WATCH_EVENT_PROPERTIES,
	checkClientEvent,
} from '../../../lib/analytics/client-events'

// The iPhone app sends every event through POST /api/telemetry/client, and the server refuses a
// whole batch for one name or key it does not list. An event the phone sends that the list does
// not carry would therefore vanish without a sound. These tests read the Swift sources and fail
// when the two sides drift.

const APPLE = fileURLToPath(new URL('../../../../../apple/', import.meta.url))
const SOURCES = join(APPLE, 'Sources')

function swiftFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) return swiftFiles(path)
		return path.endsWith('.swift') ? [path] : []
	})
}

/** The text of the first argument of every `track(` call in a Swift file. */
function firstArguments(source: string): string[] {
	const out: string[] = []
	for (const match of source.matchAll(/(?<![A-Za-z_])track\(/g)) {
		const before = source.slice(Math.max(0, match.index - 12), match.index)
		if (/func\s+$/.test(before)) continue
		let depth = 1
		let inString = false
		let end = match.index + match[0].length
		for (; end < source.length && depth > 0; end++) {
			const ch = source[end]
			if (inString) {
				if (ch === '\\') end++
				else if (ch === '"') inString = false
				continue
			}
			if (ch === '"') inString = true
			else if (ch === '(' || ch === '[') depth++
			else if (ch === ')' || ch === ']') depth--
			else if (ch === ',' && depth === 1) break
		}
		out.push(source.slice(match.index + match[0].length, end))
	}
	return out
}

/** Every event name the phone's code sends: `track("name"`, a ternary of two names, and `sendOnce(..., event: "name")`. */
function eventNamesSentByThePhone(): Map<string, string> {
	const names = new Map<string, string>()
	for (const file of swiftFiles(SOURCES)) {
		const source = readFileSync(file, 'utf8')
		for (const arg of firstArguments(source)) {
			for (const literal of arg.matchAll(/"([a-z][a-z0-9_]*)"/g)) {
				if (literal[1]) names.set(literal[1], file.replace(APPLE, ''))
			}
		}
		for (const m of source.matchAll(/sendOnce\(.*event:\s*"([a-z][a-z0-9_]*)"/g)) {
			if (m[1]) names.set(m[1], file.replace(APPLE, ''))
		}
	}
	return names
}

/** The phone's own copy of the list: event name to property keys, read from AnalyticsAllowlist.swift. */
function phoneAllowlist(marker = 'static let events'): Map<string, string[]> {
	const source = readFileSync(
		join(SOURCES, 'MaskinCore/Analytics/AnalyticsAllowlist.swift'),
		'utf8',
	)
	const start = source.indexOf(marker)
	const open = source.indexOf('[', source.indexOf('=', start))
	const result = new Map<string, string[]>()
	let i = open + 1
	let depth = 1
	let currentName: string | null = null
	let currentStart = 0
	let inString = false
	let literalStart = -1
	for (; i < source.length && depth > 0; i++) {
		const ch = source[i]
		if (inString) {
			if (ch === '"') {
				inString = false
				if (depth === 1 && source.slice(i + 1).match(/^\s*:\s*\[/)) {
					currentName = source.slice(literalStart + 1, i)
				}
			}
			continue
		}
		if (ch === '/' && source[i + 1] === '/') {
			i = source.indexOf('\n', i)
			continue
		}
		if (ch === '"') {
			inString = true
			literalStart = i
		} else if (ch === '[' || ch === '(') {
			depth++
			if (depth === 2 && ch === '[') currentStart = i
		} else if (ch === ']' || ch === ')') {
			if (depth === 2 && ch === ']' && currentName) {
				const body = source.slice(currentStart, i)
				const keys = [...body.matchAll(/"([a-z_]+)"\s*:\s*[.a-zA-Z]/g)].map((m) => m[1] as string)
				result.set(currentName, keys)
				currentName = null
			}
			depth--
		}
	}
	return result
}

describe('iPhone events and the server allowlist', () => {
	const sent = eventNamesSentByThePhone()

	it('finds the events the phone sends, so a broken reader cannot pass quietly', () => {
		for (const name of ['app_opened', 'chat_stop_clicked', 'push_notification_opened']) {
			expect(sent.has(name), name).toBe(true)
		}
		expect(sent.size).toBeGreaterThan(15)
	})

	it.each([...sent.entries()])('the server allows %s (sent from %s)', (name) => {
		const problem = checkClientEvent(0, name, {})
		expect(problem?.path.endsWith('.name') ?? false, problem?.message).toBe(false)
	})

	it("the phone's own list holds every event it sends", () => {
		const own = phoneAllowlist()
		expect([...sent.keys()].filter((name) => !own.has(name))).toEqual([])
	})

	it("the phone's list and the server's list have the same events and keys", () => {
		const own = phoneAllowlist()
		const server = new Map(
			Object.entries(EVENT_PROPERTIES).map(([name, keys]) => [name, Object.keys(keys).sort()]),
		)
		expect([...own.keys()].sort()).toEqual([...server.keys()].sort())
		for (const [name, keys] of own) {
			expect([...keys].sort(), name).toEqual(server.get(name))
		}
	})

	it('accepts chat_stop_clicked with the properties the phone sends', () => {
		expect(
			checkClientEvent(0, 'chat_stop_clicked', {
				entity_id: 's-1',
				entity_type: 'session',
				session_id: 's-1',
				chat_activity_card: true,
				seconds_running: 12,
			}),
		).toBeNull()
	})

	it('accepts the full-screen composer events with the web names, and nothing else', () => {
		for (const name of ['composer_expanded', 'composer_expanded_send']) {
			expect(checkClientEvent(0, name, { platform: 'iphone', char_count: 8412 })).toBeNull()
			expect(checkClientEvent(0, name, { platform: 'android', char_count: 1 })).not.toBeNull()
			expect(checkClientEvent(0, name, { platform: 'iphone', character_count: 1 })).not.toBeNull()
			expect(checkClientEvent(0, name, { platform: 'iphone', text: 'hello' })).not.toBeNull()
		}
	})

	it('accepts the Chats list properties the phone sends, and a list of search operators', () => {
		expect(
			checkClientEvent(0, 'chat_opened_from_list', {
				source: 'list',
				section: 'recent',
				position_bucket: '2_3',
				marker: 'unread',
				filter: 'all',
				group_by: 'none',
			}),
		).toBeNull()
		expect(checkClientEvent(0, 'chat_row_action', { action: 'done', via: 'swipe' })).toBeNull()
		expect(
			checkClientEvent(0, 'chat_list_search_used', {
				result_count_bucket: '2_5',
				operators: 'agent,from',
			}),
		).toBeNull()
		expect(
			checkClientEvent(0, 'chat_list_search_used', {
				result_count_bucket: '2_5',
				operators: 'find all my invoices',
			}),
		).not.toBeNull()
	})
})

describe('watch events and the server watch allowlist', () => {
	it("the watch's list and the server's list have the same events and keys", () => {
		const own = phoneAllowlist('static let watchEvents')
		const server = new Map(
			Object.entries(WATCH_EVENT_PROPERTIES).map(([name, keys]) => [
				name,
				Object.keys(keys).sort(),
			]),
		)
		expect(own.size).toBe(5)
		expect([...own.keys()].sort()).toEqual([...server.keys()].sort())
		for (const [name, keys] of own) {
			expect([...keys].sort(), name).toEqual(server.get(name))
		}
	})

	it('every event name the watch code records is on the list', () => {
		const source = readFileSync(join(SOURCES, 'MaskinCore/Watch/WatchEvents.swift'), 'utf8')
		const names = [...source.matchAll(/static let name = "([a-z_]+)"/g)].map((m) => m[1] as string)
		expect(names.sort()).toEqual(Object.keys(WATCH_EVENT_PROPERTIES).sort())
	})
})
