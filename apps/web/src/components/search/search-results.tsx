import { cn } from '@/lib/cn'
import { highlightText } from '@/lib/search-highlight'
import { plainSnippet, rowAge, rowTitle } from '@/lib/search/row-display'
import { st } from '@/lib/search/t'
import {
	DIRECT_MESSAGE_ROW_TYPE,
	START_CHAT_ROW_TYPE,
	type SearchResultRow,
	type SearchSourceGroup,
} from '@maskin/shared'
import { useTranslation } from 'react-i18next'
import { RowAge, RowMeta, RowTile } from './search-row-parts'

/** The heading of a result group, in the language shown. */
export function groupLabel(group: SearchSourceGroup): string {
	return st(`group.${group}`)
}

const GROUP_ORDER: SearchSourceGroup[] = [
	'chats',
	'loops',
	'agents',
	'people',
	'objects',
	'automations',
	'files',
]

/** DOM id of a result option; the field points at it with aria-activedescendant. */
export function optionId(listboxId: string, row: SearchResultRow): string {
	return `${listboxId}-${row.group}-${row.id}`
}

/**
 * The rows in the order they are drawn. Under Relevance the rows come grouped by
 * type (the endpoint sends the groups in a fixed order); under Recently updated and
 * A to Z they are one flat list. Position in this list is the position analytics reports.
 */
export function orderRows(
	rows: SearchResultRow[],
	sort: 'rel' | 'recent' | 'az',
): SearchResultRow[] {
	if (sort !== 'rel') return rows
	return GROUP_ORDER.flatMap((group) => rows.filter((row) => row.group === group))
}

/** A row the launcher leads with: a teammate's direct message, or a teammate with no chat yet. */
export function isLeadRow(row: Pick<SearchResultRow, 'type'>): boolean {
	return row.type === DIRECT_MESSAGE_ROW_TYPE || row.type === START_CHAT_ROW_TYPE
}

/** A CRM contact: an object of type contact. The launcher lists these last, under Contacts. */
export function isContactRow(row: Pick<SearchResultRow, 'group' | 'type'>): boolean {
	return row.group === 'objects' && row.type === 'contact'
}

/**
 * The launcher's rows in the order they are drawn: a teammate's direct message first, then the
 * groups as the page draws them, then CRM contacts.
 */
export function orderLauncherRows(rows: SearchResultRow[]): SearchResultRow[] {
	const rest = rows.filter((row) => !isLeadRow(row) && !isContactRow(row))
	return [...rows.filter(isLeadRow), ...orderRows(rest, 'rel'), ...rows.filter(isContactRow)]
}

interface RowProps {
	row: SearchResultRow
	query: string
	id: string
	active: boolean
	onOpen: (row: SearchResultRow) => void
}

// One row: a type tile, the title over a meta line (kind, status, sub) and a snippet, and the
// short age at the right. People rows have no age.
function ResultRow({ row, query, id, active, onOpen }: RowProps) {
	const snippet = plainSnippet(row.snippet)
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: keyboard use goes through the search field (combobox with aria-activedescendant), not through focus on the row
		<div
			id={id}
			// biome-ignore lint/a11y/useSemanticElements: an option of an ARIA listbox that the search field controls; <option> belongs to <select>
			role="option"
			tabIndex={-1}
			aria-selected={active}
			onClick={() => onOpen(row)}
			className={cn(
				'flex w-full cursor-pointer items-center gap-3 border-t border-border px-2 py-2.5 text-left transition-colors hover:bg-secondary max-lg:min-h-11 pointer-coarse:min-h-11',
				active && 'bg-secondary',
			)}
		>
			<RowTile row={row} className="size-8" />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-[15px] font-semibold text-foreground">
					{highlightText(rowTitle(row), query)}
				</span>
				<span className="truncate text-[13px] text-muted-foreground">
					<RowMeta row={row} />
				</span>
				{snippet ? (
					<span className="truncate text-xs leading-normal text-muted-foreground">
						{highlightText(snippet, query)}
					</span>
				) : null}
			</span>
			<RowAge age={rowAge(row)} />
		</div>
	)
}

interface ListProps {
	rows: SearchResultRow[]
	sort: 'rel' | 'recent' | 'az'
	query: string
	listboxId: string
	activeId: string | undefined
	/** The previous answer is on screen while a new one loads. */
	dimmed: boolean
	onOpen: (row: SearchResultRow) => void
	/** Narrows the Type filter to Files. Absent when it already is, so the link is not drawn. */
	onShowOnlyFiles?: () => void
}

export function SearchResultList({
	rows,
	sort,
	query,
	listboxId,
	activeId,
	dimmed,
	onOpen,
	onShowOnlyFiles,
}: ListProps) {
	const { t } = useTranslation('search')
	const renderRow = (row: SearchResultRow) => {
		const id = optionId(listboxId, row)
		return (
			<ResultRow
				key={id}
				row={row}
				query={query}
				id={id}
				active={id === activeId}
				onOpen={onOpen}
			/>
		)
	}
	return (
		// biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search field, the listbox is never tabbed to
		<div
			id={listboxId}
			// biome-ignore lint/a11y/useSemanticElements: the results are an ARIA listbox that the search field controls (aria-activedescendant); <select> is for form values
			role="listbox"
			aria-label={t('results.label')}
			aria-busy={dimmed}
			className={cn(
				'flex flex-col pb-8 pt-1 transition-opacity [&_mark]:bg-warning/25 [&_mark]:text-foreground',
				dimmed && 'opacity-60',
			)}
		>
			{sort === 'rel'
				? GROUP_ORDER.map((group) => {
						const groupRows = rows.filter((row) => row.group === group)
						if (groupRows.length === 0) return null
						return (
							<div
								key={group}
								// biome-ignore lint/a11y/useSemanticElements: a listbox groups its options with role=group; <fieldset> is for form controls
								role="group"
								aria-label={groupLabel(group)}
								className="flex flex-col"
							>
								<div className="flex items-baseline justify-between gap-3 px-2 pb-2 pt-4 text-[13px]">
									<span aria-hidden="true" className="font-semibold text-muted-foreground">
										{groupLabel(group)} · {groupRows.length}
									</span>
									{group === 'files' && onShowOnlyFiles ? (
										<button
											type="button"
											onClick={onShowOnlyFiles}
											className="rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11 pointer-coarse:min-h-11"
										>
											{t('results.showOnlyFiles')}
										</button>
									) : null}
								</div>
								{groupRows.map(renderRow)}
							</div>
						)
					})
				: rows.map(renderRow)}
		</div>
	)
}
