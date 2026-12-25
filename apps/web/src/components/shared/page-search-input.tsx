import { ListSearchMenu } from '@/components/shared/list-search/list-search-menu'
import { ListSearchPills } from '@/components/shared/list-search/list-search-parts'
import { Button } from '@/components/ui/button'
import { useListSearchMenu } from '@/hooks/use-list-search-menu'
import { cn } from '@/lib/cn'
import { type ListSection, listPills, wordsWithoutMention } from '@/lib/list-search'
import { focusField, usePageSearchShortcut } from '@/lib/page-search-shortcut'
import { Search, X } from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const INPUT_CLASS =
	'h-8 min-w-[6ch] flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden'

/**
 * The list pages' own search (Items, Flows, Agents), mounted through
 * `PageHeader` `actions` so it sits in the title row beside Display.
 *
 * Always a 32px soft circle with a search glyph (the design's collapsed search).
 * From `xl` up a click or focus grows it in place into the field, and it folds
 * back when it loses focus empty. Below that there is no room for a field next to
 * the New button (at 768 and 1024 the sidebar leaves the title row about 490 and
 * 710px), so a tap opens an inline field that takes over the title row (not a
 * popover), with a close control. Cmd/Ctrl+F reaches the same field (it registers
 * with `usePageSearchShortcut`), opening it first where it is collapsed.
 *
 * With `sections` the field also takes filters. Typing @ opens a menu with one section per filter
 * the page has; picking an option adds a pill inside the field. The pills are read from the
 * sections (the page's own filter state), so a pill and the page's chip are one state. With pills
 * on, the wide field grows from 224px to 360px. Backspace in an empty field removes the last pill.
 *
 * `debounceMs` holds typing back from `onChange` for pages whose search is a
 * server filter (Items), while the field itself stays responsive. A change of
 * `value` from outside (a removed filter pill) replaces the text. Esc clears the text and
 * leaves the field, so the list is not left filtered.
 */
export function PageSearchInput({
	value,
	onChange,
	label,
	debounceMs = 0,
	className,
	sections,
}: {
	value: string
	onChange: (value: string) => void
	/** Accessible name and placeholder, e.g. "Search agents". */
	label: string
	debounceMs?: number
	className?: string
	/** The page's filters. Without them the field is plain words, as before. */
	sections?: ListSection[]
}) {
	const { t } = useTranslation('leftovers')
	const [text, setText] = useState(value)
	const [open, setOpen] = useState(false)
	const [wideOpen, setWideOpen] = useState(false)
	const [row, setRow] = useState<{ left: number; top: number; width: number; height: number }>()
	const sentRef = useRef(value)
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const mobileInputRef = useRef<HTMLInputElement>(null)
	const wideInputRef = useRef<HTMLInputElement>(null)
	const iconRef = useRef<HTMLButtonElement>(null)

	useEffect(() => {
		if (value === sentRef.current) return
		sentRef.current = value
		setText(value)
	}, [value])

	useEffect(() => () => clearTimeout(timerRef.current), [])

	useEffect(() => {
		if (open) mobileInputRef.current?.focus()
	}, [open])

	// The row to take over: the shared header the icon button sits in.
	function openCollapsed(header: Element | null | undefined) {
		const box = header?.getBoundingClientRect()
		if (box) setRow({ left: box.left, top: box.top, width: box.width, height: box.height })
		setOpen(true)
	}

	// Closing the takeover removes the focused input, which would drop the caret to
	// the page body. Hand focus back to the icon button that opened it.
	function closeNarrow() {
		setOpen(false)
		iconRef.current?.focus()
	}

	usePageSearchShortcut(() => {
		// Wide: the field itself is on screen. Narrow: open the inline field (or, if it
		// is already open, put the caret back in it).
		if (focusField(wideInputRef.current)) return true
		if (open) return focusField(mobileInputRef.current)
		if (!iconRef.current) return false
		openCollapsed(iconRef.current.closest('header'))
		return true
	})

	function handleChange(next: string) {
		setText(next)
		clearTimeout(timerRef.current)
		// A trailing @word is the menu's, not a search word: the page gets the text without it.
		const sent = sections ? wordsWithoutMention(next) : next
		if (debounceMs <= 0) {
			sentRef.current = sent
			onChange(sent)
			return
		}
		timerRef.current = setTimeout(() => {
			sentRef.current = sent
			onChange(sent)
		}, debounceMs)
	}

	const noSections = useMemo<ListSection[]>(() => [], [])
	const live = sections ?? noSections
	const pills = useMemo(() => listPills(live), [live])
	const menu = useListSearchMenu({ text, sections: live, onTextChange: handleChange })
	const hasContent = text !== '' || pills.length > 0

	function removePill(pill: { sectionId: string; optionId: string }) {
		live.find((section) => section.id === pill.sectionId)?.onRemove(pill.optionId)
	}

	function clearAll() {
		handleChange('')
		for (const pill of pills) removePill(pill)
	}

	// The keys of the @ menu and of the pills; Esc is left to the caller, which knows its field.
	function onFieldKeyDown(e: KeyboardEvent<HTMLInputElement>, onEscape: () => void) {
		if (e.nativeEvent.isComposing) return
		const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
		if (menu.open && menu.rows.length > 0) {
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				e.preventDefault()
				menu.move(e.key === 'ArrowDown' ? 1 : -1)
				return
			}
			if ((e.key === 'Enter' || e.key === 'Tab') && plain) {
				e.preventDefault()
				menu.pickActive()
				return
			}
		}
		if (e.key === 'Escape') {
			// Esc puts the menu away first, then clears the words and leaves the field.
			if (menu.open) {
				e.preventDefault()
				menu.dismiss()
				return
			}
			onEscape()
			return
		}
		if (e.key === 'Backspace' && pills.length > 0) {
			const { selectionStart, selectionEnd } = e.currentTarget
			if (selectionStart === 0 && selectionEnd === 0) {
				e.preventDefault()
				const last = pills[pills.length - 1]
				if (last) removePill(last)
			}
		}
	}

	const comboProps = {
		'aria-autocomplete': (live.length > 0 ? 'list' : undefined) as 'list' | undefined,
		'aria-controls': menu.open ? menu.listboxId : undefined,
		'aria-activedescendant': menu.activeId,
	}

	const clearButton = hasContent ? (
		<button
			type="button"
			aria-label={t('shared.pageSearch.clear')}
			onClick={() => {
				clearAll()
				;(wideOpen ? wideInputRef : mobileInputRef).current?.focus()
			}}
			className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground max-[1024.02px]:size-11"
		>
			<X aria-hidden="true" className="size-3.5" />
		</button>
	) : null

	const field = (ref?: React.Ref<HTMLInputElement>) => (
		<div className="relative min-w-0 flex-1">
			<div className="flex h-8 min-w-0 items-center gap-1.5 overflow-x-auto rounded-full border border-input bg-muted pr-1.5 pl-3 [scrollbar-width:none] focus-within:ring-2 focus-within:ring-ring/30 [&::-webkit-scrollbar]:hidden">
				<Search aria-hidden size={14} className="shrink-0 text-muted-foreground" />
				<ListSearchPills pills={pills} onRemove={removePill} />
				<input
					ref={ref}
					type="search"
					value={text}
					onChange={(e) => handleChange(e.target.value)}
					onKeyDown={(e) =>
						onFieldKeyDown(e, () => {
							handleChange('')
							closeNarrow()
						})
					}
					placeholder={pills.length > 0 ? t('shared.pageSearch.addWords') : label}
					aria-label={label}
					autoComplete="off"
					spellCheck={false}
					{...comboProps}
					className={INPUT_CLASS}
				/>
				{clearButton}
			</div>
			<ListSearchMenu menu={menu} className="absolute top-full right-0 left-0 mt-1" />
		</div>
	)

	return (
		<>
			{/* The wide field. The input keeps its full width so it stays focusable while
			    collapsed; the 32px clip box is what animates. The menu hangs outside the clip. */}
			<div className={cn('relative hidden shrink-0 xl:block', className)}>
				<div
					onMouseDown={(e) => {
						if (e.target === e.currentTarget) {
							e.preventDefault()
							wideInputRef.current?.focus()
						}
					}}
					className={cn(
						'flex h-8 cursor-text items-center gap-1.5 overflow-hidden rounded-full border border-control bg-muted pr-1.5 pl-2 transition-[width] duration-300 ease-out',
						wideOpen || hasContent
							? pills.length > 0
								? 'w-[360px]'
								: 'w-56'
							: 'w-8 cursor-pointer',
					)}
				>
					<Search aria-hidden size={15} className="shrink-0 text-muted-foreground" />
					<ListSearchPills pills={pills} onRemove={removePill} />
					<input
						ref={wideInputRef}
						type="search"
						value={text}
						onChange={(e) => handleChange(e.target.value)}
						onFocus={() => setWideOpen(true)}
						onBlur={() => setWideOpen(false)}
						onKeyDown={(e) =>
							onFieldKeyDown(e, () => {
								handleChange('')
								e.currentTarget.blur()
							})
						}
						placeholder={pills.length > 0 ? t('shared.pageSearch.addWords') : label}
						aria-label={label}
						autoComplete="off"
						spellCheck={false}
						{...comboProps}
						className={cn(INPUT_CLASS, !(wideOpen || hasContent) && 'min-w-56 flex-none')}
					/>
					{clearButton}
				</div>
				{wideOpen ? (
					<ListSearchMenu menu={menu} className="absolute top-full right-0 mt-1 w-72" />
				) : null}
			</div>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				aria-label={label}
				title={label}
				ref={iconRef}
				onClick={(e) => openCollapsed(e.currentTarget.closest('header'))}
				className={cn(
					'touch-hit relative size-8 shrink-0 rounded-full border border-control bg-muted text-muted-foreground hover:bg-muted xl:hidden',
					hasContent && 'text-foreground',
				)}
			>
				<Search aria-hidden size={15} />
				{hasContent && (
					<span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
				)}
			</Button>
			{open && (
				// Takes over the title row: laid exactly over the shared header (its
				// measured box, so it clears the sidebar at md and lg), nothing under
				// it moves while it is open. The box is measured, hence the inline style.
				<div
					className="fixed z-40 flex items-center gap-2 bg-background px-4 md:px-8 lg:px-7 xl:hidden"
					style={row}
				>
					{field(mobileInputRef)}
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={t('shared.pageSearch.close')}
						onClick={closeNarrow}
						className="touch-hit relative size-[30px] shrink-0 rounded-lg text-muted-foreground"
					>
						<X aria-hidden size={15} />
					</Button>
				</div>
			)}
		</>
	)
}
