import type { UiLanguage } from '@maskin/shared'
import { t } from './translate'

/** The English nouns plainToolName writes, and the text key each one is worded with. */
const NOUN_KEYS = {
	calendar: 'digest.toolNoun.calendar',
	Drive: 'digest.toolNoun.drive',
	Meet: 'digest.toolNoun.meet',
	email: 'digest.toolNoun.email',
	Slack: 'digest.toolNoun.slack',
	LinkedIn: 'digest.toolNoun.linkedin',
	GitHub: 'digest.toolNoun.github',
} as const

/** The English kinds plainToolName writes, and the text key each one is worded with. */
const KIND_KEYS = {
	'new items': 'digest.toolKind.new',
	changes: 'digest.toolKind.changes',
	removals: 'digest.toolKind.removals',
	requests: 'digest.toolKind.requests',
} as const

/**
 * A phrase from plainToolName ("calendar changes", "tool requests") in the reader's language, in
 * the singular for a count of one ("calendar change"). The phrase is the English one the mail data
 * carries; the words are looked up, never guessed, so an unknown phrase comes back as it was.
 */
export function toolPhrase(language: UiLanguage, what: string, count: number): string {
	if (what === 'tool requests') return t(language, 'digest.toolGeneric', { count })
	for (const [kindEn, kindKey] of Object.entries(KIND_KEYS)) {
		if (!what.endsWith(` ${kindEn}`)) continue
		const nounEn = what.slice(0, -(kindEn.length + 1))
		const nounKey = NOUN_KEYS[nounEn as keyof typeof NOUN_KEYS]
		if (!nounKey) break
		return t(language, 'digest.toolPhrase', {
			noun: t(language, nounKey),
			kind: t(language, kindKey as 'digest.toolKind.new', { count }),
		})
	}
	return count === 1 ? what.replace(/s$/, '') : what
}
