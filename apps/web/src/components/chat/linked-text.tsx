import { Fragment } from 'react'

const URL_PATTERN = /https?:\/\/[^\s<>"]+/g

/** Splits a trailing run of sentence punctuation (and an unmatched closing bracket) off a found URL. */
function trimUrl(raw: string): { url: string; rest: string } {
	let url = raw
	while (url.length > 0) {
		const last = url[url.length - 1] as string
		const unmatchedBracket =
			(last === ')' && !url.includes('(')) ||
			(last === ']' && !url.includes('[')) ||
			(last === '}' && !url.includes('{'))
		if (!'.,;:!?\'"'.includes(last) && !unmatchedBracket) break
		url = url.slice(0, -1)
	}
	return { url, rest: raw.slice(url.length) }
}

/** Plain text with every http(s) address drawn as a link that opens in a new tab. */
export function LinkedText({ text }: { text: string }) {
	const parts: React.ReactNode[] = []
	let last = 0
	for (const match of text.matchAll(URL_PATTERN)) {
		const { url, rest } = trimUrl(match[0])
		if (!url) continue
		const start = match.index ?? 0
		if (start > last) parts.push(text.slice(last, start))
		parts.push(
			<a
				key={start}
				href={url}
				target="_blank"
				rel="noopener noreferrer"
				className="break-all text-primary underline underline-offset-2 hover:opacity-80"
			>
				{url}
			</a>,
		)
		if (rest) parts.push(rest)
		last = start + match[0].length
	}
	if (last < text.length) parts.push(text.slice(last))
	return (
		<>
			{parts.map((part, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a fixed split of one string
				<Fragment key={i}>{part}</Fragment>
			))}
		</>
	)
}
