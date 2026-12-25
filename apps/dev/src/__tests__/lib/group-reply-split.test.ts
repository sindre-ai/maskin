import { describe, expect, it } from 'vitest'
import { GROUP_REPLY_MAX_INLINE, splitGroupReply } from '../../lib/group-reply-split'

const detail = 'More detail about the finding and how it was checked. '.repeat(20)

describe('splitGroupReply', () => {
	it('leaves a reply of 600 characters or less as one message', () => {
		expect(splitGroupReply('Done. Shipped to production.')).toBeNull()
		expect(splitGroupReply('a'.repeat(GROUP_REPLY_MAX_INLINE))).toBeNull()
	})

	it('splits a long reply at the first blank line', () => {
		const split = splitGroupReply(`It is fixed. The cache was stale.\n\n${detail}`)
		expect(split?.head).toBe('It is fixed. The cache was stale.')
		expect(split?.rest).toBe(detail.trim())
	})

	it('cuts a long first paragraph after three sentences', () => {
		const split = splitGroupReply(`One. Two. Three. Four. Five.\n\n${detail}`)
		expect(split?.head).toBe('One. Two. Three.')
		expect(split?.rest.startsWith('Four. Five.')).toBe(true)
		expect(split?.rest.endsWith(detail.trim())).toBe(true)
	})

	it('cuts at three sentences when there is no blank line', () => {
		const split = splitGroupReply(`One. Two? Three! ${detail}`)
		expect(split?.head).toBe('One. Two? Three!')
		expect(split?.rest).toBe(detail.trim())
	})

	it('does not cut after an abbreviation', () => {
		const split = splitGroupReply(
			`Use a cache, e.g. Redis. It is quick. Do it. Then more. ${detail}`,
		)
		expect(split?.head).toBe('Use a cache, e.g. Redis. It is quick. Do it.')
	})

	it('posts whole when there is nothing to put in a thread', () => {
		expect(splitGroupReply(`${'word '.repeat(150).trim()}.`)).toBeNull()
		expect(splitGroupReply(`First. Second. Third. ${'x'.repeat(700)}`)?.head).toBe(
			'First. Second. Third.',
		)
	})

	it('posts whole when the first paragraph opens a code block', () => {
		expect(splitGroupReply(`\`\`\`ts\nconst a = 1\n\n${detail}\n\`\`\``)).toBeNull()
	})
})
