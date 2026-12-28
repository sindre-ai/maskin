// Shared stopword set for `q` tokenization — kept verbatim in sync with the
// offline eval harness so a post-merge run against the seeded fixtures returns
// the same rows in the same order as the pre-merge T1 numbers.
export const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
	'a',
	'an',
	'and',
	'are',
	'as',
	'at',
	'be',
	'been',
	'but',
	'by',
	'can',
	'could',
	'did',
	'do',
	'does',
	'for',
	'from',
	'has',
	'have',
	'how',
	'i',
	'if',
	'in',
	'into',
	'is',
	'it',
	'its',
	'just',
	'not',
	'of',
	'on',
	'or',
	'over',
	'past',
	'per',
	'should',
	'so',
	'than',
	'that',
	'the',
	'their',
	'them',
	'then',
	'there',
	'they',
	'this',
	'to',
	'up',
	'was',
	'we',
	'were',
	'what',
	'when',
	'where',
	'which',
	'while',
	'who',
	'why',
	'will',
	'with',
	'you',
	'your',
])

/**
 * Tokenizer for the `q` search parameter. Ports the offline-eval harness rule
 * verbatim so a post-merge run reproduces T1's numbers against the same seeded
 * fixtures:
 *   lowercase → replace `[^a-z0-9\s_-]+` with space → split on whitespace →
 *   drop tokens shorter than 3 chars or in the shared stopword set → dedupe
 *   preserving first-seen order.
 * then keep only the first MAX_SEARCH_TOKENS distinct words (the rest are ignored,
 * not an error): every word adds an ILIKE pair to the WHERE and to the rank
 * ORDER BY, so a 10-word query cost 9.5 s on production against 0.8 s for two.
 * Empty / whitespace / punctuation-only / all-stopword inputs collapse to `[]`,
 * which the caller uses to fall through to an unfiltered result set.
 */
export const MAX_SEARCH_TOKENS = 6

export function tokenizeSearchQuery(q: string): string[] {
	if (!q) return []
	const normalized = q.toLowerCase().replace(/[^a-z0-9\s_-]+/g, ' ')
	const seen = new Set<string>()
	const tokens: string[] = []
	for (const token of normalized.split(/\s+/)) {
		if (token.length < 3) continue
		if (SEARCH_STOPWORDS.has(token)) continue
		if (seen.has(token)) continue
		seen.add(token)
		tokens.push(token)
		if (tokens.length >= MAX_SEARCH_TOKENS) break
	}
	return tokens
}
