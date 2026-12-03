// The @ menu's state: which rows are showing for the words typed so far, which one
// is highlighted, and whether Esc has put it away. The field owns the keys, the host
// (page or launcher) owns where the menu is drawn. Focus never leaves the input.

import { getStoredActor } from '@/lib/auth'
import { type MenuRows, type TypeOption, findMention, menuRows } from '@/lib/search/mention'
import type { SearchParts } from '@/lib/search/parts'
import type { ParticipantOption, Vocabulary } from '@/lib/search/vocabulary'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'

export type PickVia = 'click' | 'tab' | 'keyboard'

/** One selectable row of the menu: a "Search in" type or a person or agent. */
export type MenuItem =
	| { kind: 'type'; id: string; option: TypeOption }
	| { kind: 'participant'; id: string; option: ParticipantOption }

export interface ParticipantMenuState {
	/** The menu is showing: an @word is being typed and Esc has not put it away. */
	open: boolean
	/** The rows by section, for drawing. Null while closed. */
	sections: MenuRows | null
	/** Every selectable row in order (types, then people): what the arrows walk. */
	items: MenuItem[]
	listboxId: string
	activeIndex: number
	/** DOM id of the highlighted row, for aria-activedescendant. */
	activeId: string | undefined
	move: (delta: 1 | -1) => void
	pick: (item: MenuItem, via: PickVia) => void
	pickActive: (via: PickVia) => void
	dismiss: () => void
}

export function participantOptionId(listboxId: string, id: string): string {
	return `${listboxId}-${id}`
}

export function useParticipantMenu(input: {
	parts: SearchParts
	/** Who can be picked. */
	options: ParticipantOption[]
	vocab: Vocabulary
	onPick: (item: MenuItem, via: PickVia) => void
}): ParticipantMenuState {
	const { parts, options, vocab, onPick } = input
	const listboxId = useId()
	// The text at the moment Esc was pressed: the menu stays away until the text changes.
	const [dismissedAt, setDismissedAt] = useState<string | null>(null)
	const [active, setActive] = useState(0)

	const sections = useMemo(() => menuRows(parts, vocab, options), [parts, vocab, options])
	const items = useMemo<MenuItem[]>(
		() =>
			sections
				? [
						...sections.types.map((option): MenuItem => ({ kind: 'type', id: option.id, option })),
						...sections.people.map(
							(option): MenuItem => ({ kind: 'participant', id: option.id, option }),
						),
					]
				: [],
		[sections],
	)
	const open = sections !== null && dismissedAt !== parts.text
	const query = findMention(parts.text)?.query
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts at the top row
	useEffect(() => {
		setActive(0)
	}, [query])

	const activeIndex = Math.min(active, Math.max(items.length - 1, 0))
	const activeRow = items[activeIndex]

	const move = useCallback(
		(delta: 1 | -1) => setActive((i) => (i + delta + items.length) % Math.max(items.length, 1)),
		[items.length],
	)
	const pickActive = useCallback(
		(via: PickVia) => {
			if (activeRow) onPick(activeRow, via)
		},
		[activeRow, onPick],
	)
	const dismiss = useCallback(() => setDismissedAt(parts.text), [parts.text])

	return {
		open,
		sections: open ? sections : null,
		items,
		listboxId,
		activeIndex,
		activeId: open && activeRow ? participantOptionId(listboxId, activeRow.id) : undefined,
		move,
		pick: onPick,
		pickActive,
		dismiss,
	}
}

/**
 * Who the @ menu offers: every person and agent in the workspace except the caller,
 * who is in all of their own chats.
 */
export function useParticipantOptions(vocab: Vocabulary): ParticipantOption[] {
	return useMemo(() => {
		const selfId = getStoredActor()?.id
		return [...vocab.participants.values()].filter((p) => p.id !== selfId)
	}, [vocab])
}
