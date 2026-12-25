// The list pages' own search (Chats, Items, Flows, Agents): one @ menu with a section for each
// filter the page already has, pills in the field that are the page's filter state, a count line
// and the empty copy. Pure data in, plain data out; the components only render it. The Search
// page's own menu lives in search/mention.ts.

import type { DisplayFilterSectionModel } from '@/components/objects/data-table/display-filter-section'
import i18n from '@/lib/i18n'
import { findMention } from '@/lib/search/mention'

export const MAX_SECTION_ROWS = 8

/** A person or agent: the row shows an avatar and the pill carries the name alone. */
export interface ListActor {
	id: string
	name: string
	type: 'human' | 'agent'
}

export interface ListOption {
	/** Stable within its section. */
	id: string
	label: string
	/** Extra words that start it, such as "unread" for a status. */
	aliases?: string[]
	actor?: ListActor
}

/** One filter the page has. Selecting and removing go straight to the page's own state. */
export interface ListSection {
	id: string
	/** Menu heading and pill prefix: Show, Team, With, Type, Status, Driver, Area. */
	heading: string
	options: ListOption[]
	/** Option ids that are on right now, read from the page's state. */
	selected: string[]
	/** Turns the option on. A single-choice section replaces its old value. */
	onSelect: (optionId: string) => void
	/** Turns the option off. */
	onRemove: (optionId: string) => void
}

export interface ListPill {
	key: string
	sectionId: string
	optionId: string
	/** "Type: Bets", or a person's name alone. */
	label: string
	actor?: ListActor
}

/** The pills for what is on: every selected option of every section, in section order. */
export function listPills(sections: ListSection[]): ListPill[] {
	return sections.flatMap((section) =>
		section.selected.map((optionId) => {
			const option = section.options.find((o) => o.id === optionId)
			const label = option?.label ?? optionId
			return {
				key: `${section.id}:${optionId}`,
				sectionId: section.id,
				optionId,
				label: option?.actor ? label : `${section.heading}: ${label}`,
				actor: option?.actor,
			}
		}),
	)
}

/** True when the text, or the text from the start of any word on, starts with the needle (lowercase). */
function startsWithWord(text: string, needle: string): boolean {
	const lower = text.toLowerCase()
	return [0, ...[...lower.matchAll(/\s+(?=\S)/g)].map((m) => (m.index ?? 0) + m[0].length)].some(
		(at) => lower.startsWith(needle, at),
	)
}

export interface MenuRow {
	/** Unique across the menu, for the DOM and for keys. */
	id: string
	section: ListSection
	option: ListOption
}

export interface MenuGroup {
	section: ListSection
	rows: MenuRow[]
	/** The muted line when a typed @word matches nothing in the section. */
	empty: string | null
}

/**
 * The menu for the text as it stands: one group per section, filtered by the letters after the @
 * (start of any word in the name or an alias, or the heading itself, which lists the whole
 * section). Options that are on already are left out. With nothing typed a section with no rows
 * is not drawn; once letters are typed it says so in one muted line. Null without an @word.
 */
export function listMenu(text: string, sections: ListSection[]): MenuGroup[] | null {
	const mention = findMention(text)
	if (!mention) return null
	const needle = mention.query.trim().toLowerCase()
	return sections
		.map((section) => {
			const sectionMatches = needle !== '' && startsWithWord(section.heading, needle)
			const rows = section.options
				.filter((o) => !section.selected.includes(o.id))
				.filter(
					(o) =>
						needle === '' ||
						sectionMatches ||
						startsWithWord(o.label, needle) ||
						(o.aliases ?? []).some((a) => a.toLowerCase().startsWith(needle)),
				)
				.slice(0, MAX_SECTION_ROWS)
				.map((option) => ({ id: `${section.id}:${option.id}`, section, option }))
			const empty =
				rows.length === 0 && needle !== ''
					? section.options.some((o) => o.actor)
						? i18n.t('shared.listSearch.nobodyNamed', {
								ns: 'leftovers',
								query: mention.query.trim(),
							})
						: i18n.t('shared.listSearch.nothingStarts', {
								ns: 'leftovers',
								heading: section.heading.toLowerCase(),
								query: mention.query.trim(),
							})
					: null
			return { section, rows, empty }
		})
		.filter((g) => g.rows.length > 0 || g.empty !== null)
}

/**
 * The words a list searches for: the text without a trailing @word, which belongs to the menu
 * and is not searched while it is typed (so the list does not empty on a bare @).
 */
export function wordsWithoutMention(text: string): string {
	const mention = findMention(text)
	return mention ? text.slice(0, mention.start) : text
}

/** Every selectable row in the order the arrow keys walk. */
export function menuRowsOf(groups: MenuGroup[] | null): MenuRow[] {
	return groups ? groups.flatMap((g) => g.rows) : []
}

/** Picking a row: the @word leaves the text and the section selects the option. Returns the new text. */
export function pickRow(text: string, row: MenuRow): string {
	const mention = findMention(text)
	row.section.onSelect(row.option.id)
	return mention ? text.slice(0, mention.start) : text
}

/** Plural and singular of a list's noun: chats, items, flows, agents. */
export interface Noun {
	plural: string
	singular: string
}

/** "5 chats" with nothing typed, "2 of 6 items" with words or pills, "1 of 6 items" for one. */
export function countLine(noun: Noun, shown: number, total: number, narrowed: boolean): string {
	const word = (n: number) => (n === 1 ? noun.singular : noun.plural)
	if (!narrowed)
		return i18n.t('shared.listSearch.count', { ns: 'leftovers', shown, noun: word(shown) })
	return i18n.t('shared.listSearch.countOf', {
		ns: 'leftovers',
		shown,
		total,
		noun: word(total),
	})
}

export function emptyHint(): string {
	return i18n.t('shared.listSearch.emptyHint', { ns: 'leftovers' })
}

/** "No chats match “xy”", or "No chats match these filters" when only pills are on. */
export function emptyTitle(noun: Noun, words: string): string {
	const text = words.trim()
	return text
		? i18n.t('shared.listSearch.noMatchText', { ns: 'leftovers', noun: noun.plural, text })
		: i18n.t('shared.listSearch.noMatchFilters', { ns: 'leftovers', noun: noun.plural })
}

/**
 * A section built from the page's Display filter model, so the pills and the page's chips are one
 * state: an option is selected when the model says it is active, and picking or removing one is
 * the model's own toggle. `actors` names the options that are people or agents.
 */
export function sectionFromDisplay(
	model: DisplayFilterSectionModel,
	{
		heading,
		actors,
		aliases,
		capitalize,
	}: {
		heading?: string
		actors?: ReadonlyMap<string, ListActor>
		aliases?: Record<string, string[]>
		/** Show the labels with a capital first letter (statuses are stored in lower case). */
		capitalize?: boolean
	} = {},
): ListSection {
	const byId = new Map(model.options.map((o) => [o.id, o]))
	return {
		id: model.id,
		heading: heading ?? model.label,
		options: model.options.map((o) => ({
			id: o.id,
			label: capitalize ? o.label.charAt(0).toUpperCase() + o.label.slice(1) : o.label,
			aliases: aliases?.[o.id],
			actor: actors?.get(o.id),
		})),
		selected: model.options.filter((o) => o.active).map((o) => o.id),
		onSelect: (id) => {
			const option = byId.get(id)
			if (option && !option.active) option.onToggle()
		},
		onRemove: (id) => {
			const option = byId.get(id)
			if (option?.active) option.onToggle()
		},
	}
}

/** The page's filter models for the sections the list offers, in the order given. */
export function sectionsFromDisplay(
	models: DisplayFilterSectionModel[],
	pick: Array<{
		id: string
		heading?: string
		actors?: ReadonlyMap<string, ListActor>
		aliases?: Record<string, string[]>
		capitalize?: boolean
	}>,
): ListSection[] {
	return pick.flatMap(({ id, ...rest }) => {
		const model = models.find((m) => m.id === id)
		return model && model.options.length > 0 ? [sectionFromDisplay(model, rest)] : []
	})
}
