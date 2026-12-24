/** What a reply was written in, for the reply_language tracking property. Codes only. */
export type ReplyLanguage = 'da' | 'en' | 'other'

const DANISH_WORDS = new Set([
	'og',
	'er',
	'det',
	'der',
	'ikke',
	'jeg',
	'du',
	'vi',
	'til',
	'af',
	'på',
	'med',
	'har',
	'som',
	'en',
	'et',
	'for',
	'den',
	'de',
	'kan',
	'skal',
	'vil',
	'jer',
	'din',
	'dit',
	'dine',
	'også',
	'men',
	'hvis',
	'fra',
	'om',
	'nu',
	'ja',
	'nej',
	'så',
	'være',
	'blevet',
	'bliver',
	'meget',
	'hej',
	'tak',
	'ingen',
	'noget',
	'denne',
	'dette',
	'disse',
	'hvad',
	'hvor',
	'når',
	'mig',
	'dig',
	'os',
])

const ENGLISH_WORDS = new Set([
	'the',
	'and',
	'is',
	'are',
	'was',
	'were',
	'to',
	'of',
	'in',
	'it',
	'that',
	'this',
	'for',
	'with',
	'on',
	'you',
	'your',
	'we',
	'not',
	'be',
	'have',
	'has',
	'will',
	'can',
	'if',
	'but',
	'or',
	'an',
	'a',
	'as',
	'at',
	'from',
	'by',
	'so',
	'they',
	'there',
	'what',
	'when',
	'which',
	'no',
	'yes',
	'hey',
	'thanks',
	'done',
	'my',
	'me',
])

const MIN_WORDS = 4

/**
 * A cheap check of which language a reply is in: Danish, English or other. It counts common
 * words of each language (plus æ, ø and å, which English does not use) and answers 'other' for
 * text too short or too mixed to call. Only the code leaves this function, never the text.
 */
export function detectReplyLanguage(text: string | null | undefined): ReplyLanguage {
	if (!text) return 'other'
	// Links, code, ids and markup are not language.
	const plain = text
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`[^`]*`/g, ' ')
		.replace(/\]\([^)]*\)/g, ' ')
		.replace(/https?:\/\/\S+/g, ' ')
		.toLowerCase()
	const words = plain.match(/[\p{L}]+/gu) ?? []
	if (words.length < MIN_WORDS) return 'other'

	let danish = 0
	let english = 0
	for (const word of words) {
		const danishLetters = /[æøå]/.test(word)
		if (danishLetters) danish += 2
		// "for" and "en" belong to both languages: they count for neither side alone.
		if (DANISH_WORDS.has(word) && !ENGLISH_WORDS.has(word)) danish += 1
		else if (ENGLISH_WORDS.has(word) && !DANISH_WORDS.has(word)) english += 1
	}
	const known = danish + english
	// Under one known word in ten: not Danish or English as far as this check can tell.
	if (known === 0 || known / words.length < 0.1) return 'other'
	if (danish >= english * 1.5 && danish > 0) return 'da'
	if (english >= danish * 1.5 && english > 0) return 'en'
	return 'other'
}
