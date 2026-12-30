import { describe, expect, it } from 'vitest'

// The leftovers wording is one pair of files per group (locales/leftovers/<group>.en.json and
// .da.json). A key that exists in only one language shows as a raw key or as English in Danish.
const en = import.meta.glob<Record<string, string>>('../../locales/leftovers/*.en.json', {
	eager: true,
	import: 'default',
})
const da = import.meta.glob<Record<string, string>>('../../locales/leftovers/*.da.json', {
	eager: true,
	import: 'default',
})

const groupOf = (path: string) => path.replace(/^.*\/(.+)\.(en|da)\.json$/, '$1')

// English picks "a" or "an" with an article slot. Danish has no such slot, so it is left out of the
// parity check. Every other slot must match in both languages.
const ENGLISH_ONLY_SLOTS = new Set(['article'])

describe('leftovers wording', () => {
	it('has a Danish file for every English file and the other way round', () => {
		expect(Object.keys(da).map(groupOf).sort()).toEqual(Object.keys(en).map(groupOf).sort())
	})

	for (const [path, english] of Object.entries(en)) {
		const group = groupOf(path)
		const danishPath = Object.keys(da).find((p) => groupOf(p) === group)
		it(`${group}: same keys in both languages, no empty Danish, same slots`, () => {
			const danish = danishPath ? da[danishPath] : {}
			expect(Object.keys(danish).sort()).toEqual(Object.keys(english).sort())
			for (const [key, value] of Object.entries(danish)) {
				expect(value.trim(), key).not.toBe('')
				const slots = (text: string) =>
					[...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
						.map((m) => m[1])
						.filter((slot) => !ENGLISH_ONLY_SLOTS.has(slot))
				expect(new Set(slots(value)), key).toEqual(new Set(slots(english[key] ?? '')))
			}
		})
	}
})
