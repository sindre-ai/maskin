import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { UI_LANGUAGES } from '../i18n/languages'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'i18n')

function load(lng: string): Record<string, string> {
	return JSON.parse(readFileSync(join(dir, `shared.${lng}.json`), 'utf8'))
}

const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

describe('shared wording', () => {
	const en = load('en')

	for (const lng of UI_LANGUAGES) {
		const texts = load(lng)

		it(`${lng}: has exactly the keys English has`, () => {
			expect(Object.keys(texts).sort()).toEqual(Object.keys(en).sort())
		})

		it(`${lng}: keys are sorted and no text is empty`, () => {
			const keys = Object.keys(texts)
			expect(keys).toEqual([...keys].sort())
			for (const [key, text] of Object.entries(texts)) {
				expect(text.trim(), key).not.toBe('')
			}
		})

		it(`${lng}: uses the same slots as English in every sentence`, () => {
			for (const [key, text] of Object.entries(texts)) {
				expect(slots(text), key).toEqual(slots(en[key] ?? ''))
			}
		})

		it(`${lng}: every plural has both forms`, () => {
			for (const key of Object.keys(texts)) {
				if (key.endsWith('_one')) expect(texts[key.replace(/_one$/, '_other')], key).toBeDefined()
				if (key.endsWith('_other')) expect(texts[key.replace(/_other$/, '_one')], key).toBeDefined()
			}
		})
	}
})
