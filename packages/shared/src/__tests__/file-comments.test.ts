import { describe, expect, it } from 'vitest'
import {
	MAX_TEXT_ANCHOR_QUOTE,
	createFileCommentSchema,
	fileCommentSchema,
	updateFileCommentSchema,
} from '../schemas/file-comments'

const base = { body: 'a comment', positionDoc: { x: 0.2, y: 0.4 } }
const anchor = { quote: 'the quoted passage', prefix: 'before ', suffix: ' after' }

describe('createFileCommentSchema text anchor', () => {
	it('accepts a comment without a text anchor', () => {
		expect(createFileCommentSchema.safeParse(base).success).toBe(true)
	})

	it('accepts a comment with a text anchor', () => {
		const parsed = createFileCommentSchema.parse({ ...base, textAnchor: anchor })
		expect(parsed.textAnchor).toEqual(anchor)
	})

	it('accepts a null text anchor', () => {
		expect(createFileCommentSchema.safeParse({ ...base, textAnchor: null }).success).toBe(true)
	})

	it('accepts a quote of exactly 500 characters', () => {
		const textAnchor = { ...anchor, quote: 'q'.repeat(MAX_TEXT_ANCHOR_QUOTE) }
		expect(createFileCommentSchema.safeParse({ ...base, textAnchor }).success).toBe(true)
	})

	it('rejects a quote longer than 500 characters', () => {
		const textAnchor = { ...anchor, quote: 'q'.repeat(MAX_TEXT_ANCHOR_QUOTE + 1) }
		expect(createFileCommentSchema.safeParse({ ...base, textAnchor }).success).toBe(false)
	})

	it('rejects an empty quote', () => {
		const textAnchor = { ...anchor, quote: '' }
		expect(createFileCommentSchema.safeParse({ ...base, textAnchor }).success).toBe(false)
	})

	it('keeps positionDoc required when a text anchor is present', () => {
		const withoutPosition = { body: 'a comment', textAnchor: anchor }
		expect(createFileCommentSchema.safeParse(withoutPosition).success).toBe(false)
	})
})

describe('fileCommentSchema text anchor', () => {
	const row = {
		id: '11111111-1111-4111-8111-111111111111',
		fileId: '22222222-2222-4222-8222-222222222222',
		page: null,
		positionDoc: { x: 0.2, y: 0.4 },
		selector: null,
		authorId: '33333333-3333-4333-8333-333333333333',
		body: 'a comment',
		parentId: null,
		roundId: null,
		resolvedAt: null,
		resolvedBy: null,
		createdAt: '2026-10-19T00:00:00.000Z',
		updatedAt: '2026-10-19T00:00:00.000Z',
	}

	it('parses a comment with and without a text anchor', () => {
		expect(fileCommentSchema.safeParse({ ...row, textAnchor: anchor }).success).toBe(true)
		expect(fileCommentSchema.safeParse({ ...row, textAnchor: null }).success).toBe(true)
		expect(fileCommentSchema.safeParse(row).success).toBe(true)
	})
})

describe('createFileCommentSchema design mark', () => {
	const mark = {
		kind: 'comment',
		pageId: 'list',
		pageSource: 'hash',
		pageName: 'All items',
		elementText: 'Buy milk',
		bounds: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
	}

	it('accepts a comment without a design mark and with a null one', () => {
		expect(createFileCommentSchema.safeParse(base).success).toBe(true)
		expect(createFileCommentSchema.safeParse({ ...base, designMark: null }).success).toBe(true)
	})

	it('accepts a design mark, with no page for a single-page mockup', () => {
		expect(createFileCommentSchema.safeParse({ ...base, designMark: mark }).success).toBe(true)
		const single = { ...mark, pageId: null, pageSource: null, pageName: null }
		expect(createFileCommentSchema.safeParse({ ...base, designMark: single }).success).toBe(true)
	})

	it('caps the element text at 300 characters', () => {
		const ok = { ...mark, elementText: 'x'.repeat(300) }
		const tooLong = { ...mark, elementText: 'x'.repeat(301) }
		expect(createFileCommentSchema.safeParse({ ...base, designMark: ok }).success).toBe(true)
		expect(createFileCommentSchema.safeParse({ ...base, designMark: tooLong }).success).toBe(false)
	})

	it('rejects extra keys, so a picture cannot be smuggled in as base64', () => {
		const withImage = { ...mark, image: 'data:image/png;base64,AAAA' }
		expect(createFileCommentSchema.safeParse({ ...base, designMark: withImage }).success).toBe(
			false,
		)
	})

	it('rejects an unknown kind and an unknown page source', () => {
		expect(
			createFileCommentSchema.safeParse({ ...base, designMark: { ...mark, kind: 'delete' } })
				.success,
		).toBe(false)
		expect(
			createFileCommentSchema.safeParse({ ...base, designMark: { ...mark, pageSource: 'url' } })
				.success,
		).toBe(false)
	})

	it('accepts edit, remove and duplicate, with the old and new text on an edit', () => {
		for (const kind of ['edit', 'remove', 'duplicate']) {
			expect(
				createFileCommentSchema.safeParse({ ...base, designMark: { ...mark, kind } }).success,
			).toBe(true)
		}
		const edit = { ...mark, kind: 'edit', oldText: 'Buy milk', newText: 'Buy oat milk' }
		expect(createFileCommentSchema.safeParse({ ...base, designMark: edit }).success).toBe(true)
		const tooLong = { ...edit, newText: 'x'.repeat(1001) }
		expect(createFileCommentSchema.safeParse({ ...base, designMark: tooLong }).success).toBe(false)
	})
})

describe('updateFileCommentSchema selector', () => {
	it('accepts a selector on its own, and a null one', () => {
		expect(
			updateFileCommentSchema.safeParse({ selector: 'body > div:nth-of-type(2)' }).success,
		).toBe(true)
		expect(updateFileCommentSchema.safeParse({ selector: null }).success).toBe(true)
	})

	it('still rejects an empty update, and a selector over 1000 characters', () => {
		expect(updateFileCommentSchema.safeParse({}).success).toBe(false)
		expect(updateFileCommentSchema.safeParse({ selector: 's'.repeat(1001) }).success).toBe(false)
	})
})
