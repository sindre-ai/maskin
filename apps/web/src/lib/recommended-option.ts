/** A trailing " (Recommended)" or "[recommended]" the agent put on an option's label. */
const RECOMMENDED_SUFFIX = /\s*[([]\s*recommended\s*[)\]]\s*$/i

/**
 * An option's label as it is drawn, and whether it carries the Recommended tag. The tag shows when
 * the option has the recommended flag or the label ends in "(Recommended)", and the drawn text
 * drops that suffix. Display only: the label sent to the server stays the one the card holds.
 */
export function splitRecommended(option: { label: string; recommended?: boolean }): {
	text: string
	recommended: boolean
} {
	const stripped = option.label.replace(RECOMMENDED_SUFFIX, '')
	// A label that is only the marker keeps itself, so the option is never drawn empty.
	const text = stripped === '' ? option.label : stripped
	return { text, recommended: option.recommended === true || text !== option.label }
}
