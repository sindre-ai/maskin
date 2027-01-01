import { describe, expect, it } from 'vitest'

// The wording of integrations, billing and the Settings pages beyond General (locales/area).
const en = import.meta.glob<Record<string, string>>('../../locales/area/*.en.json', {
	eager: true,
	import: 'default',
})
const da = import.meta.glob<Record<string, string>>('../../locales/area/*.da.json', {
	eager: true,
	import: 'default',
})

const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
const group = (path: string) => path.replace(/^.*\/area\//, '').replace(/\.(en|da)\.json$/, '')

describe('area wording', () => {
	it('has a Danish file for every English file and the other way round', () => {
		expect(Object.keys(da).map(group).sort()).toEqual(Object.keys(en).map(group).sort())
	})

	for (const [path, english] of Object.entries(en)) {
		const name = group(path)
		it(`${name}: same keys and slots in Danish and English, keys start with the group`, () => {
			const danish = Object.entries(da).find(([p]) => group(p) === name)?.[1] ?? {}
			expect(Object.keys(danish).sort()).toEqual(Object.keys(english).sort())
			for (const [key, text] of Object.entries(danish)) {
				expect(key.startsWith(`${name}.`), key).toBe(true)
				expect(slots(text), key).toEqual(slots(english[key] ?? ''))
				expect(text.trim(), key).not.toBe('')
			}
		})
	}
})
