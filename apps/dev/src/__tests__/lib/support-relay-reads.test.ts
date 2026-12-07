import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CHAT_PARTICIPANT_READS, WORKSPACE_MEMBER_READS } from '../fixtures/support-relay-reads'

// The repo root: this file is apps/dev/src/__tests__/lib/.
const ROOT = join(__dirname, '..', '..', '..', '..', '..')

function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue
		const full = join(dir, name)
		if (statSync(full).isDirectory()) sourceFiles(full, out)
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full)
	}
	return out
}

function filesMatching(roots: string[], pattern: RegExp): string[] {
	return roots
		.flatMap((r) => sourceFiles(join(ROOT, r)))
		.filter((f) => pattern.test(readFileSync(f, 'utf8')))
		.map((f) => relative(ROOT, f))
		.sort()
}

const ROOTS = ['apps/dev/src', 'packages/auth/src', 'packages/db/src', 'packages/mcp/src']
// The relay service names the table in its own SQL, and the schema file defines it: neither reads
// it to count or list people.
const NOT_READERS = new Set(['apps/dev/src/services/support-relay.ts', 'packages/db/src/schema.ts'])

describe('support relay: every place that reads members is on the list', () => {
	it('lists every file that reads workspace_members, and nothing stale', () => {
		const found = filesMatching(ROOTS, /workspaceMembers|workspace_members/).filter(
			(f) => !NOT_READERS.has(f),
		)
		const listed = [...WORKSPACE_MEMBER_READS].sort()
		const unlisted = found.filter((f) => !listed.includes(f))
		const stale = listed.filter((f) => !found.includes(f))
		expect(
			unlisted,
			'a file now reads workspace_members and is not on the list: read it, then add it to WORKSPACE_MEMBER_READS in __tests__/fixtures/support-relay-reads.ts (fine, because a relay actor has no membership row)',
		).toEqual([])
		expect(stale, 'listed but no longer reads workspace_members: remove it from the list').toEqual(
			[],
		)
	})

	it('lists every file that reads conversation_participants, marked fine or must-exclude', () => {
		const found = filesMatching(
			['apps/dev/src'],
			/conversationParticipants|conversation_participants/,
		)
			.map((f) => f.replace('apps/dev/src/', ''))
			.filter((f) => !NOT_READERS.has(`apps/dev/src/${f}`) && f !== 'briefing-deck.ts')
		const listed = Object.keys(CHAT_PARTICIPANT_READS).sort()
		expect(
			found.filter((f) => !listed.includes(f)),
			'a file now reads conversation_participants and is not on the list: a relay actor is a real participant of its chat, so decide fine or must-exclude in __tests__/fixtures/support-relay-reads.ts',
		).toEqual([])
		expect(listed.filter((f) => !found.includes(f))).toEqual([])
	})

	it('gives every must-exclude place a reason, and the known places are marked', () => {
		const mustExclude = Object.entries(CHAT_PARTICIPANT_READS)
			.filter(([, v]) => v.verdict === 'must-exclude')
			.map(([k]) => k)
			.sort()
		expect(mustExclude).toEqual([
			'lib/person-timezone.ts',
			'services/chat-notifications.ts',
			'services/chat-origin-routing.ts',
			'services/conversation-messages.ts',
			'services/session-origin.ts',
		])
		for (const v of Object.values(CHAT_PARTICIPANT_READS)) expect(v.why.length).toBeGreaterThan(10)
	})

	it('has the exclusion in the source of every must-exclude place', () => {
		for (const [file, v] of Object.entries(CHAT_PARTICIPANT_READS)) {
			if (v.verdict !== 'must-exclude') continue
			const src = readFileSync(join(ROOT, 'apps/dev/src', file), 'utf8')
			expect(src, `${file} must exclude the relay actor`).toMatch(
				/isNotSupportRelayActor|support_relay/,
			)
		}
	})
})
