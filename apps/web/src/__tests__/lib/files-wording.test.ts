import { formatSize } from '@/lib/file-utils'
import { setLanguageChoice } from '@/lib/ui-language'
import { afterEach, describe, expect, it } from 'vitest'

// The wording of the files and search screens: one Danish and one English file per namespace.
const en = import.meta.glob<Record<string, string>>(
	'../../locales/{files,fileview,filereview,search}.en.json',
	{ eager: true, import: 'default' },
)
const da = import.meta.glob<Record<string, string>>(
	'../../locales/{files,fileview,filereview,search}.da.json',
	{ eager: true, import: 'default' },
)

const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
const name = (path: string) => path.replace(/^.*\/locales\//, '').replace(/\.(en|da)\.json$/, '')

afterEach(() => setLanguageChoice(null))

describe('files and search wording', () => {
	it('has a Danish file for every English file', () => {
		expect(Object.keys(da).map(name).sort()).toEqual(Object.keys(en).map(name).sort())
	})

	for (const [path, english] of Object.entries(en)) {
		const group = name(path)
		it(`${group}: same keys and slots in Danish and English`, () => {
			const danish = Object.entries(da).find(([p]) => name(p) === group)?.[1] ?? {}
			expect(Object.keys(danish).sort()).toEqual(Object.keys(english).sort())
			for (const [key, text] of Object.entries(danish)) {
				expect(slots(text), key).toEqual(slots(english[key] ?? ''))
				expect(text.trim(), key).not.toBe('')
				expect(text, key).not.toMatch(/[–—]/)
			}
		})
	}
})

describe('file sizes', () => {
	it('use a decimal comma in Danish and a point in English', () => {
		setLanguageChoice('da')
		expect(formatSize(1536)).toBe('1,5 KB')
		expect(formatSize(512)).toBe('512 B')
		setLanguageChoice('en')
		expect(formatSize(1536)).toBe('1.5 KB')
	})
})
