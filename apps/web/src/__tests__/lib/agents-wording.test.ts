import agentsDa from '@/locales/agents.da.json'
import agentsEn from '@/locales/agents.en.json'
import { describe, expect, it } from 'vitest'

const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

describe('agents wording', () => {
	const en = agentsEn as Record<string, string>
	const da = agentsDa as Record<string, string>

	it('has the same keys in Danish and English', () => {
		expect(Object.keys(da).sort()).toEqual(Object.keys(en).sort())
	})

	it('uses the same slots in every sentence and leaves no text empty', () => {
		for (const [key, text] of Object.entries(da)) {
			expect(slots(text), key).toEqual(slots(en[key] ?? ''))
			expect(text.trim(), key).not.toBe('')
		}
	})

	it('gives every plural both forms', () => {
		for (const texts of [en, da]) {
			for (const key of Object.keys(texts)) {
				if (key.endsWith('_one')) expect(texts[key.replace(/_one$/, '_other')], key).toBeDefined()
				if (key.endsWith('_other')) expect(texts[key.replace(/_other$/, '_one')], key).toBeDefined()
			}
		}
	})
})
