// Reciprocal rank fusion for the two lists agent search merges: the word match and the
// meaning match. Each list gives an id 1 / (k + rank) points (rank starts at 1) and the
// points add up. k = 60 is the constant the bet's spec names.

export const RRF_K = 60

/**
 * Merge two ranked id lists into one, best first. An id in both lists adds both scores.
 * On equal scores the id that came from the word list sorts first (the word list is
 * inserted first and the sort is stable), then the earlier id within a list.
 */
export function fuseRankedIds(
	wordIds: readonly string[],
	meaningIds: readonly string[],
	k: number = RRF_K,
): string[] {
	const scores = new Map<string, number>()
	const add = (ids: readonly string[]) => {
		const seen = new Set<string>()
		let rank = 0
		for (const id of ids) {
			if (seen.has(id)) continue
			seen.add(id)
			rank += 1
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank))
		}
	}
	add(wordIds)
	add(meaningIds)
	return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}
