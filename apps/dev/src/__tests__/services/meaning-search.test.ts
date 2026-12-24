import { randomUUID } from 'node:crypto'
import {
	type MeaningSearchDeps,
	isMeaningSearchSettingOn,
	mergeWithMeaning,
} from '../../services/meaning-search'
import { buildObject } from '../factories'
import { createTestContext } from '../setup'

const wsId = randomUUID()

function deps(over: Partial<MeaningSearchDeps> = {}): MeaningSearchDeps {
	return {
		isEnabled: vi.fn().mockResolvedValue(true),
		embedQueryText: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
		...over,
	}
}

function input(over: Record<string, unknown>) {
	const { db, mockResults } = createTestContext()
	const a = buildObject({ workspaceId: wsId, title: 'A' })
	const b = buildObject({ workspaceId: wsId, title: 'B' })
	const c = buildObject({ workspaceId: wsId, title: 'C' })
	return {
		mockResults,
		a,
		b,
		c,
		args: {
			db,
			workspaceId: wsId,
			q: 'what did we decide on refunds',
			limit: 3,
			meaningConditions: [],
			wordRows: [a, b] as never[],
			firstPage: true,
			...over,
		},
	}
}

describe('mergeWithMeaning', () => {
	it('merges meaning hits into the first page and fetches meaning-only rows', async () => {
		const { mockResults, a, b, c, args } = input({})
		// 1st select: nearest ids (c, then b). 2nd select: the row for c, which the word leg lacks.
		mockResults.selectQueue = [[{ id: c.id }, { id: b.id }], [c]]
		const out = await mergeWithMeaning({ ...args, deps: deps() } as never)
		expect(out.rows.map((r) => r.id)).toEqual([b.id, a.id, c.id])
		expect(out.meaningEnabled).toBe(true)
		expect(out.meaningOk).toBe(true)
		expect(out.meaningOnlyHits).toBe(1)
	})

	it('keeps the page size', async () => {
		const { mockResults, c, args } = input({ limit: 2 })
		mockResults.selectQueue = [[{ id: c.id }], [c]]
		const out = await mergeWithMeaning({ ...args, deps: deps() } as never)
		expect(out.rows).toHaveLength(2)
	})

	it('returns the word rows unchanged when the model call fails', async () => {
		const { a, b, args } = input({})
		const d = deps({ embedQueryText: vi.fn().mockRejectedValue(new Error('502')) })
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningEnabled).toBe(true)
		expect(out.meaningOk).toBe(false)
		expect(out.meaningOnlyHits).toBe(0)
	})

	it('returns the word rows unchanged when the model returns no vector', async () => {
		const { a, b, args } = input({})
		const d = deps({ embedQueryText: vi.fn().mockResolvedValue(null) })
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningOk).toBe(false)
	})

	it('returns the word rows unchanged when the model call times out', async () => {
		const { a, b, args } = input({ timeoutMs: 20 })
		const d = deps({
			embedQueryText: () => new Promise<number[] | null>(() => {}),
		})
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningOk).toBe(false)
	})

	it('returns the word rows unchanged when the meaning table or extension is missing', async () => {
		const { mockResults, a, b, args } = input({})
		mockResults.selectError = new Error('relation "object_embeddings" does not exist')
		const out = await mergeWithMeaning({ ...args, deps: deps() } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningOk).toBe(false)
	})

	it('returns the word rows and makes no model call when the setting is off', async () => {
		const { a, b, args } = input({})
		const d = deps({ isEnabled: vi.fn().mockResolvedValue(false) })
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningEnabled).toBe(false)
		expect(d.embedQueryText).not.toHaveBeenCalled()
	})

	it('makes no meaning call on a later page', async () => {
		const { a, b, args } = input({ firstPage: false })
		const d = deps()
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(d.isEnabled).not.toHaveBeenCalled()
		expect(d.embedQueryText).not.toHaveBeenCalled()
	})

	it('returns the word rows when the on/off check itself throws', async () => {
		const { a, b, args } = input({})
		const d = deps({ isEnabled: vi.fn().mockRejectedValue(new Error('db down')) })
		const out = await mergeWithMeaning({ ...args, deps: d } as never)
		expect(out.rows).toEqual([a, b])
		expect(out.meaningEnabled).toBe(false)
	})
})

describe('isMeaningSearchSettingOn', () => {
	it('is off unless the setting is true or 1', () => {
		expect(isMeaningSearchSettingOn({})).toBe(false)
		expect(isMeaningSearchSettingOn({ MASKIN_MEANING_SEARCH: 'no' })).toBe(false)
		// The copies setting alone does not switch search on.
		expect(isMeaningSearchSettingOn({ MASKIN_MEANING_COPIES: 'true' })).toBe(false)
		expect(isMeaningSearchSettingOn({ MASKIN_MEANING_SEARCH: 'true' })).toBe(true)
		expect(isMeaningSearchSettingOn({ MASKIN_MEANING_SEARCH: ' 1 ' })).toBe(true)
	})
})
