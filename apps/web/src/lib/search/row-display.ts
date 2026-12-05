// How a search row reads on screen. The endpoint sends the raw title and sub line;
// both surfaces (the page and the launcher) pass them through here so a blank title
// and a trigger type read the same everywhere.

import { formatCompact } from '@/components/shared/relative-time'
import type { SearchResultRow } from '@maskin/shared'

// An automation's sub line is its trigger type. People know these as how it starts.
const TRIGGER_TYPE_WORDS: Record<string, string> = {
	cron: 'Schedule',
	event: 'Event',
	reminder: 'Reminder',
}

/** An object can have no title; its row still needs something to click. */
export function rowTitle(row: Pick<SearchResultRow, 'title'>): string {
	return row.title.trim() === '' ? 'Untitled' : row.title
}

/** The muted text after the title, or undefined when there is none. */
export function rowSub(row: Pick<SearchResultRow, 'group' | 'sub'>): string | undefined {
	if (!row.sub) return undefined
	if (row.group === 'automations') return TRIGGER_TYPE_WORDS[row.sub] ?? row.sub
	return row.sub
}

/** The row's age at the right ("20m", "3d"), or undefined for a person (their
 *  updatedAt is a profile edit, which misleads) and for a row with no time. */
export function rowAge(row: Pick<SearchResultRow, 'group' | 'updatedAt'>): string | undefined {
	if (row.group === 'people' || !row.updatedAt) return undefined
	return formatCompact(new Date(row.updatedAt), 30)
}

/** A body that starts as markdown ("> **In one line:** ...") read as plain words. */
export function plainSnippet(text: string | null | undefined): string | undefined {
	if (!text) return undefined
	const plain = text
		.replace(/```/g, ' ')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+\.)\s+/gm, '')
		.replace(/(\*\*|__|~~|\*|`)/g, '')
		.replace(/\s+/g, ' ')
		.trim()
	return plain === '' ? undefined : plain
}
