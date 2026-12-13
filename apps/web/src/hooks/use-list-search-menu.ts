// The list pages' @ menu state: which rows show for the words typed so far, which one is
// highlighted, and whether Esc has put it away. The field owns the keys and where the menu is
// drawn; focus never leaves the input.

import {
	type ListSection,
	type MenuGroup,
	type MenuRow,
	listMenu,
	menuRowsOf,
	pickRow,
} from '@/lib/list-search'
import { findMention } from '@/lib/search/mention'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'

export interface ListSearchMenuState {
	open: boolean
	groups: MenuGroup[]
	rows: MenuRow[]
	listboxId: string
	activeIndex: number
	/** DOM id of the highlighted row, for aria-activedescendant. */
	activeId: string | undefined
	move: (delta: 1 | -1) => void
	pick: (row: MenuRow) => void
	pickActive: () => void
	dismiss: () => void
}

export function listOptionId(listboxId: string, rowId: string): string {
	return `${listboxId}-${rowId}`
}

export function useListSearchMenu({
	text,
	sections,
	onTextChange,
}: {
	text: string
	sections: ListSection[]
	/** Called with the text after a pick, the @word removed. */
	onTextChange: (next: string) => void
}): ListSearchMenuState {
	const listboxId = useId()
	// The text at the moment Esc was pressed: the menu stays away until the text changes.
	const [dismissedAt, setDismissedAt] = useState<string | null>(null)
	const [active, setActive] = useState(0)

	const groups = useMemo(() => listMenu(text, sections), [text, sections])
	const rows = useMemo(() => menuRowsOf(groups), [groups])
	const open = groups !== null && dismissedAt !== text
	const query = findMention(text)?.query
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts at the top row
	useEffect(() => {
		setActive(0)
	}, [query])

	const activeIndex = Math.min(active, Math.max(rows.length - 1, 0))
	const activeRow = rows[activeIndex]

	const move = useCallback(
		(delta: 1 | -1) => setActive((i) => (i + delta + rows.length) % Math.max(rows.length, 1)),
		[rows.length],
	)
	const pick = useCallback(
		(row: MenuRow) => {
			onTextChange(pickRow(text, row))
			setActive(0)
		},
		[text, onTextChange],
	)
	const pickActive = useCallback(() => {
		if (activeRow) pick(activeRow)
	}, [activeRow, pick])
	const dismiss = useCallback(() => setDismissedAt(text), [text])

	return {
		open,
		groups: groups ?? [],
		rows,
		listboxId,
		activeIndex,
		activeId: open && activeRow ? listOptionId(listboxId, activeRow.id) : undefined,
		move,
		pick,
		pickActive,
		dismiss,
	}
}
