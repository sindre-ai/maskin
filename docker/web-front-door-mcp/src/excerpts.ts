/**
 * Picks the passages of a page that best match a question. Plain text ranking (BM25), no model,
 * nothing fetched, nothing saved. The page is cut into passages of about 700 characters, each
 * passage is scored on the question's words, and the best few come back with where they sit.
 */

export const MAX_EXCERPTS = 5
const TARGET = 700

export interface Excerpt {
	text: string
	/** Character offsets of the passage in the page text this call read (start included, end excluded). */
	start: number
	end: number
	score: number
}

const STOPWORDS = new Set(
	(
		'a an and are as at be by for from has have how i in is it its of on or that the this to was ' +
		'what when where which who why will with you your og er en et i af at til for med som på de det den ' +
		'der har hvad hvor hvem hvordan hvornår'
	).split(' '),
)

/** Lower case words, with a plain trailing s dropped so "prices" finds "price". */
export function tokens(text: string): string[] {
	const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
	return words.map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w))
}

function queryTerms(query: string): string[] {
	const all = [...new Set(tokens(query))]
	const content = all.filter((t) => !STOPWORDS.has(t))
	return content.length > 0 ? content : all
}

type Range = [number, number]

/** Cuts one long stretch at a sentence end or a space, never in the middle of a word if it can help it. */
function splitLong(text: string, start: number, end: number): Range[] {
	const out: Range[] = []
	let p = start
	while (end - p > TARGET) {
		const slice = text.slice(p, p + TARGET)
		let cut = -1
		for (const m of slice.matchAll(/[.!?]["')\]]*\s/g)) cut = m.index + m[0].length
		if (cut < TARGET * 0.4) cut = slice.lastIndexOf(' ')
		if (cut < TARGET * 0.4) cut = TARGET
		out.push([p, p + slice.slice(0, cut).trimEnd().length])
		p += cut
		while (p < end && /\s/.test(text[p] ?? '')) p++
	}
	if (p < end) out.push([p, end])
	return out
}

/** Paragraphs, long ones split, then packed together until a passage is about TARGET long. */
export function passages(text: string): Range[] {
	const units: Range[] = []
	for (const m of text.matchAll(/(?:[^\n]+\n?)+/g)) {
		const start = m.index
		const end = start + m[0].trimEnd().length
		if (end <= start) continue
		if (end - start > TARGET) units.push(...splitLong(text, start, end))
		else units.push([start, end])
	}
	const out: Range[] = []
	let cur: Range | null = null
	for (const unit of units) {
		if (cur && unit[1] - cur[0] > TARGET) {
			out.push(cur)
			cur = null
		}
		cur = cur ? [cur[0], unit[1]] : unit
	}
	if (cur) out.push(cur)
	return out
}

/** The best passages for the question, best first. Empty when no passage has any of its words. */
export function bestExcerpts(text: string, query: string, limit = MAX_EXCERPTS): Excerpt[] {
	const terms = queryTerms(query)
	if (terms.length === 0) return []
	const ranges = passages(text)
	const counts = ranges.map(([s, e]) => {
		const tf = new Map<string, number>()
		const toks = tokens(text.slice(s, e))
		for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1)
		return { tf, len: toks.length }
	})
	const n = ranges.length
	const avg = counts.reduce((sum, c) => sum + c.len, 0) / Math.max(n, 1) || 1
	const idf = new Map(
		terms.map((t) => {
			const df = counts.filter((c) => c.tf.has(t)).length
			return [t, Math.log(1 + (n - df + 0.5) / (df + 0.5))] as const
		}),
	)
	const k1 = 1.2
	const b = 0.75
	const scored: Excerpt[] = []
	ranges.forEach(([start, end], i) => {
		const c = counts[i]
		if (!c) return
		let score = 0
		for (const t of terms) {
			const f = c.tf.get(t) ?? 0
			if (f === 0) continue
			score += (idf.get(t) ?? 0) * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.len) / avg)))
		}
		if (score > 0) {
			scored.push({
				text: text.slice(start, end),
				start,
				end,
				score: Math.round(score * 100) / 100,
			})
		}
	})
	return scored.sort((a, z) => z.score - a.score || a.start - z.start).slice(0, limit)
}
