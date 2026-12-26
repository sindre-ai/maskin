import { RRF_K, fuseRankedIds } from '../../lib/rank-fusion'

describe('fuseRankedIds', () => {
	it('uses constant 60', () => {
		expect(RRF_K).toBe(60)
	})

	it('puts an item both lists found above items only one list found', () => {
		expect(fuseRankedIds(['a', 'b', 'c'], ['x', 'c', 'y'])).toEqual(['c', 'a', 'x', 'b', 'y'])
	})

	it('puts the word list first on equal scores', () => {
		// a is word rank 1, x is meaning rank 1: same score, word first.
		expect(fuseRankedIds(['a'], ['x'])).toEqual(['a', 'x'])
		expect(fuseRankedIds(['a', 'b'], ['x', 'y'])).toEqual(['a', 'x', 'b', 'y'])
	})

	it('returns the word list as is when the meaning list is empty', () => {
		expect(fuseRankedIds(['a', 'b', 'c'], [])).toEqual(['a', 'b', 'c'])
	})

	it('lists an id once even when a list repeats it', () => {
		expect(fuseRankedIds(['a', 'a', 'b'], ['b'])).toEqual(['b', 'a'])
	})
})
