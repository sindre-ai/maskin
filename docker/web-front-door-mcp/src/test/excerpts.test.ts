import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bestExcerpts, passages } from '../excerpts.js'

test('passages stay near 700 characters and point back into the text', () => {
	const text = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(' ')
	const ranges = passages(text)
	assert.ok(ranges.length > 1)
	for (const [s, e] of ranges) {
		assert.ok(e - s <= 760)
		assert.equal(text.slice(s, e), text.slice(s, e).trim())
	}
})

test('a question finds the passage with its words, in any case and with a plural', () => {
	const text = 'Intro about nothing.\n\nOur Prices start at 10 euro.\n\nContact us by phone.'
	const out = bestExcerpts(text, 'price?')
	assert.equal(out.length, 1)
	assert.match(out[0]?.text ?? '', /Prices start at 10 euro/)
	assert.equal(text.slice(out[0]?.start, out[0]?.end), out[0]?.text)
})

test('returns at most five, best first, and nothing for a blank or unmatched question', () => {
	const text = Array.from({ length: 12 }, (_, i) => `Cats ${i}. ${'x'.repeat(700)}`).join('\n\n')
	assert.equal(bestExcerpts(text, 'cats').length, 5)
	assert.deepEqual(bestExcerpts(text, '???'), [])
	assert.deepEqual(bestExcerpts(text, 'zebra'), [])
})
