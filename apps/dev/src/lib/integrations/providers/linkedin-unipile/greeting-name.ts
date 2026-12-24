/**
 * The first name a note opens with ("Hej Thomas," gives "Thomas"), and whether it belongs to
 * the person the note goes to. An invite once went out opening "Hej Thomas" to Marinus because a
 * batch reused a colleague's draft; the send refuses that instead of trusting the draft.
 *
 * Only a plain opening counts: Hej or Hi, one capitalised name, then a comma, full stop,
 * exclamation or colon, a line break or the end of the note. "Hi there", "Hej med dig" and
 * "Hi I'm Magnus" carry no name and are never checked.
 */
const GREETING = /^\s*(?:[Hh]ej|[Hh]i)[ \t]+(\p{Lu}[\p{L}-]*)(?=[ \t]*(?:[,.!:\r\n]|$))/u

export function greetingFirstName(note: string): string | null {
	return GREETING.exec(note)?.[1] ?? null
}

/** Lowercase, accents removed, so "Søren" and "soren" or "José" and "Jose" compare equal. */
function fold(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.replace(/ø/gi, 'o')
		.replace(/æ/gi, 'ae')
		.replace(/å/gi, 'a')
		.toLowerCase()
}

/**
 * True when the greeting name is one of the words in the profile name. Any word, not only the
 * first, so a title in front ("Dr. Thomas Hansen") or a double first name does not refuse a
 * correct greeting. A profile with no name cannot be checked and counts as a match.
 */
export function greetingMatchesProfile(greetingName: string, profileName: string): boolean {
	const words = profileName
		.split(/[\s,]+/)
		.map((word) => fold(word).replace(/[^\p{L}-]/gu, ''))
		.filter(Boolean)
	if (words.length === 0) return true
	const greeting = fold(greetingName)
	return words.some((word) => word === greeting || word.split('-').includes(greeting))
}
