import { type MessageSources, messageSourcesSchema } from '@maskin/shared'

/**
 * An agent ends its closing answer with one hidden last line that names where its figures came
 * from: <!--sources {"version":1,"items":[{"name":"...","as_of":"2026-12-05T20:16:00+01:00"}]}-->
 * The server takes that line out of the text and saves it as the message's `sources`, so the
 * reader sees clean text and an app that knows `sources` can draw a footer. Only the last line
 * counts, and only valid JSON in the saved shape is kept: anything else gives no sources, so
 * nothing is drawn or made up. The line is removed either way, because it is not for people.
 */
const SOURCES_LINE = /(?:^|\n)[ \t]*<!--\s*sources\s+([\s\S]*?)\s*-->[ \t]*$/

export function extractAnswerSources(text: string): {
	text: string
	sources: MessageSources | null
} {
	const match = SOURCES_LINE.exec(text)
	if (!match) return { text, sources: null }
	const stripped = text.slice(0, match.index).trimEnd()
	// Nothing left to say: keep the text as it was rather than post an empty answer.
	if (!stripped) return { text, sources: null }
	try {
		const parsed = messageSourcesSchema.safeParse(JSON.parse(match[1] ?? ''))
		return { text: stripped, sources: parsed.success ? parsed.data : null }
	} catch {
		return { text: stripped, sources: null }
	}
}
