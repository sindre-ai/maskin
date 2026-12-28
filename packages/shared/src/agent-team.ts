/**
 * An agent's team is its first tag. This is the one rule behind the Agents page (Group by Team)
 * and the Chats team filter, so the two always agree.
 */

/** Tags compare without regard to case, digits by value: "team 2" before "Team 10". */
export function compareTags(a: string, b: string): number {
	return (
		a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }) ||
		(a < b ? -1 : a > b ? 1 : 0)
	)
}

/**
 * The lowercase key of an agent's team: its first tag (see `compareTags`) after trimming and
 * dropping blanks. Undefined for an agent with no tags. Tags that differ only in case are one team.
 */
export function teamKeyOfTags(tags: readonly string[] | null | undefined): string | undefined {
	const cleaned = (tags ?? []).map((t) => t.trim()).filter(Boolean)
	const first = [...cleaned].sort(compareTags)[0]
	return first === undefined ? undefined : first.toLowerCase()
}
