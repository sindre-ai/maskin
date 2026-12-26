import { uiLocale } from '@/lib/ui-language'
import type { MessageSources } from '@maskin/shared'

/** "5 Dec, 20:16": the day and the clock, always, because a source can be days old. */
export function sourceTime(iso: string): string | null {
	const date = new Date(iso)
	if (Number.isNaN(date.getTime())) return null
	const day = date.toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' })
	const clock = date.toLocaleTimeString(uiLocale(), {
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	})
	return `${day}, ${clock}`
}

/**
 * The end of an answer that names where its figures came from: "Sources: Tasks list · As of
 * 5 Dec, 20:16". With several sources the time is the oldest one, because the answer is only as
 * fresh as its stalest source. An answer with no sources draws nothing.
 */
export function AnswerSources({ sources }: { sources?: MessageSources }) {
	if (!sources || sources.items.length === 0) return null
	const oldest = sources.items
		.map((item) => item.as_of)
		.filter((iso) => !Number.isNaN(new Date(iso).getTime()))
		.sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0]
	const asOf = oldest ? sourceTime(oldest) : null
	const names = sources.items.map((item) => item.name).join(', ')
	return (
		<p
			className="mt-1.5 break-words text-[11px] text-muted-foreground"
			data-testid="answer-sources"
		>
			Sources: {names}
			{asOf ? ` · As of ${asOf}` : null}
		</p>
	)
}
