import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notesSection, whatsNewFor } from './asc-submit-review.mjs'

const TWO_SECTIONS = `# 2.0

- New thing.

# 1.9

- Old thing.
`

test('sends only the first section: the current version, not the ones below it', () => {
	assert.equal(notesSection(TWO_SECTIONS).version, '2.0')
	assert.equal(notesSection(TWO_SECTIONS).whatsNew, '- New thing.')
	assert.equal(whatsNewFor(TWO_SECTIONS, '2.0'), '- New thing.')
})

test('fails when the first line names another version', () => {
	assert.throws(
		() => whatsNewFor(TWO_SECTIONS, '2.1'),
		(error) => error.retryable === false && /not 2\.1/.test(error.message),
	)
})
