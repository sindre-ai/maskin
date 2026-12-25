import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import chatsDa from '@/locales/chats.da.json'
import chatsEn from '@/locales/chats.en.json'
import { describe, expect, it } from 'vitest'

const slots = (text: string) =>
	[...text.matchAll(/\{\{(\w+)\}\}/g)]
		.map((m) => m[1])
		.filter((slot, i, all) => all.indexOf(slot) === i)
		.sort()
const en = chatsEn as Record<string, string>
const da = chatsDa as Record<string, string>

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name)
		if (statSync(path).isDirectory()) return sourceFiles(path)
		return /\.tsx?$/.test(name) ? [path] : []
	})
}

describe('chats wording', () => {
	it('has the same keys and slots in Danish and English', () => {
		expect(Object.keys(da).sort()).toEqual(Object.keys(en).sort())
		for (const [key, text] of Object.entries(en)) {
			expect(slots(da[key] ?? ''), key).toEqual(slots(text))
			expect((da[key] ?? '').trim(), key).not.toBe('')
		}
	})

	it('has both plural forms for every counted sentence', () => {
		for (const key of Object.keys(en)) {
			if (key.endsWith('_one')) expect(en[key.replace(/_one$/, '_other')], key).toBeDefined()
			if (key.endsWith('_other')) expect(en[key.replace(/_other$/, '_one')], key).toBeDefined()
		}
	})

	it('has every key the chat screens ask for', () => {
		const root = join(__dirname, '..', '..')
		const files = [
			...sourceFiles(join(root, 'components', 'chat')),
			...sourceFiles(join(root, 'routes', '_authed', '$workspaceId', 'chats')),
			join(root, 'routes', '_authed', '$workspaceId', 'chats.tsx'),
		]
		const asked = new Set<string>()
		for (const file of files) {
			const text = readFileSync(file, 'utf8')
			for (const m of text.matchAll(/\bt\(\s*'([A-Za-z0-9_$]+\.[A-Za-z0-9_.]+)'/g)) asked.add(m[1])
			for (const m of text.matchAll(/i18nKey="([A-Za-z0-9_$]+\.[A-Za-z0-9_.]+)"/g)) asked.add(m[1])
		}
		expect(asked.size).toBeGreaterThan(0)
		const known = (key: string) => key in en || `${key}_one` in en
		expect([...asked].filter((key) => !known(key)).sort()).toEqual([])
	})
})
