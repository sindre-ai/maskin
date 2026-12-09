// The @ menu in the search field: typing a word that starts with @ offers the
// workspace's people and agents, and picking one turns the typed @word into a
// participant pill (only chats that person or agent is in). Pure data in, plain
// data out. A leading @ that matches nobody offers nothing and stays plain text.

import { SEARCH_MAX_PARTICIPANTS } from '@maskin/shared'
import { type SearchParts, addPill, hasPill, pillValues } from './parts'
import type { ParticipantOption, Vocabulary } from './vocabulary'

export const MAX_MENU_ROWS = 8

export interface Mention {
	/** Index of the @ in the text. */
	start: number
	/** What was typed after the @, to the end of the text. */
	query: string
}

/**
 * The last @ that begins a word, or null. The query runs to the end of the text, so a
 * name with a space in it ("@product marketing") keeps filtering as it is typed.
 */
export function findMention(text: string): Mention | null {
	const m = /(?:^|\s)@([^@]*)$/.exec(text)
	if (!m) return null
	return { start: m.index + m[0].length - m[1].length - 1, query: m[1] }
}

/** True when the text, or the rest of it from the start of any word, starts with the needle (lowercase). */
function startsWithWord(text: string, needle: string): boolean {
	const lower = text.toLowerCase()
	if (lower.startsWith(needle)) return true
	for (const m of lower.matchAll(/\s+/g)) {
		if (lower.startsWith(needle, (m.index ?? 0) + m[0].length)) return true
	}
	return false
}

/**
 * The people and agents with a name that starts with the query at its start or at the start
 * of any word, names that start with it first. Already-picked actors are left out, and
 * nothing is offered once the cap is reached.
 */
export function matchParticipants(
	options: Iterable<ParticipantOption>,
	query: string,
	picked: string[],
): ParticipantOption[] {
	if (picked.length >= SEARCH_MAX_PARTICIPANTS) return []
	const needle = query.trim().toLowerCase()
	const rank = (name: string) => (name.toLowerCase().startsWith(needle) ? 0 : 1)
	return [...options]
		.filter((o) => !picked.includes(o.id) && startsWithWord(o.name, needle))
		.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
		.slice(0, MAX_MENU_ROWS)
}

/** The people and agents to show for the text as it stands; empty when there is no @word or nobody matches it. */
export function mentionRows(
	parts: SearchParts,
	options: Iterable<ParticipantOption>,
): ParticipantOption[] {
	const mention = findMention(parts.text)
	if (!mention) return []
	return matchParticipants(options, mention.query, pillValues(parts, 'participant'))
}

/** One row of the "Search in" section: a scope, or a bundle of item types. */
export interface TypeOption {
	/** Stable id for the DOM and for keys. */
	id: string
	/** Plural name shown in the menu: Chats, Flows, Bets. */
	label: string
	/** What typing it looks like: @chat. */
	alias: string
	hint: string
	/** The type keys picking it adds as pills. */
	keys: string[]
	/** Item types show only once the letters after the @ start them. */
	needsQuery: boolean
}

const ITEM_KEYS = ['bet', 'task', 'insight']

/** The "Search in" rows the vocabulary supports, in menu order. */
function typeOptions(vocab: Vocabulary): TypeOption[] {
	const label = (key: string, fallback: string) => vocab.typeLabels.get(key) ?? fallback
	const scopes: [string, string, string, string][] = [
		['chat', 'Chats', 'chat', 'Search only chats'],
		['loop', 'Flows', 'flow', 'Search only flows'],
		['agent', 'Agents', 'agent', 'Search only agents'],
		['person', 'People', 'person', 'Search only people'],
	]
	const options: TypeOption[] = scopes.map(([key, fallback, alias, hint]) => ({
		id: `type:${key}`,
		label: label(key, fallback),
		alias: `@${alias}`,
		hint,
		keys: [key],
		needsQuery: false,
	}))
	const itemKeys = ITEM_KEYS.filter((k) => vocab.typeLabels.has(k))
	if (itemKeys.length > 0) {
		options.push({
			id: 'type:items',
			label: 'Items',
			alias: '@item',
			hint: 'Bets, tasks, insights',
			keys: itemKeys,
			needsQuery: false,
		})
	}
	options.push({
		id: 'type:automation',
		label: label('automation', 'Automations'),
		alias: '@automation',
		hint: 'Search only automations',
		keys: ['automation'],
		needsQuery: false,
	})
	options.push({
		id: 'type:file',
		label: label('file', 'Files'),
		alias: '@file',
		hint: 'Pages, images, documents',
		keys: ['file'],
		needsQuery: false,
	})
	const fileKinds: [string, string, string][] = [
		['file_image', '@image', 'PNG, JPG, SVG, GIF'],
		['file_html', '@html', 'HTML files'],
		['file_document', '@pdf', 'PDF, Word, Markdown'],
	]
	for (const [key, alias, hint] of fileKinds) {
		options.push({
			id: `type:${key}`,
			label: label(key, key),
			alias,
			hint,
			keys: [key],
			needsQuery: true,
		})
	}
	for (const key of itemKeys) {
		options.push({
			id: `type:${key}`,
			label: label(key, key),
			alias: `@${key}`,
			hint: label(key, key),
			keys: [key],
			needsQuery: true,
		})
	}
	return options
}

/**
 * The "Search in" rows for the text after the @: those with a name or alias that starts
 * with it (at the start of any word). A row whose types are all picked already is left out.
 */
export function matchTypes(vocab: Vocabulary, query: string, parts: SearchParts): TypeOption[] {
	const needle = query.trim().toLowerCase()
	return typeOptions(vocab).filter((o) => {
		if (o.keys.every((k) => hasPill(parts, 'type', k))) return false
		if (o.needsQuery && !needle) return false
		return startsWithWord(o.label, needle) || startsWithWord(o.alias.slice(1), needle)
	})
}

/** What the menu shows: both sections for the @word, or null when there is none. */
export interface MenuRows {
	query: string
	types: TypeOption[]
	people: ParticipantOption[]
}

export function menuRows(
	parts: SearchParts,
	vocab: Vocabulary,
	options: Iterable<ParticipantOption>,
): MenuRows | null {
	const mention = findMention(parts.text)
	if (!mention) return null
	return {
		query: mention.query.trim(),
		types: matchTypes(vocab, mention.query, parts),
		people: matchParticipants(options, mention.query, pillValues(parts, 'participant')),
	}
}

/** Picking a "Search in" row. The @word leaves the text and a type pill takes its place for each key. */
export function pickTypes(parts: SearchParts, keys: string[]): SearchParts {
	const mention = findMention(parts.text)
	if (!mention) return parts
	return keys.reduce((acc, value) => addPill(acc, { kind: 'type', value }), {
		...parts,
		text: parts.text.slice(0, mention.start),
	})
}

/**
 * Picking a row. The @word leaves the text and a participant pill takes its place.
 * The pill keeps no typed word: removing it only drops the filter, so the menu does
 * not pop open again.
 */
export function pickParticipant(parts: SearchParts, id: string): SearchParts {
	const mention = findMention(parts.text)
	if (!mention) return parts
	return addPill(
		{ ...parts, text: parts.text.slice(0, mention.start) },
		{ kind: 'participant', value: id },
	)
}
