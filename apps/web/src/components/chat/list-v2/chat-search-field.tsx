import { ListSearchMenu } from '@/components/shared/list-search/list-search-menu'
import { ListSearchPills } from '@/components/shared/list-search/list-search-parts'
import { useActors } from '@/hooks/use-actors'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import { useListSearchMenu } from '@/hooks/use-list-search-menu'
import { type OperatorToken, SEARCH_OPERATOR_HINTS, operatorBeingTyped } from '@/lib/chat-list-v2'
import {
	type ChatPillOperator,
	chatToken,
	composeChatQuery,
	splitChatQuery,
	withoutChatPill,
} from '@/lib/chat-search-pills'
import { cn } from '@/lib/cn'
import { type ListActor, type ListSection, listPills } from '@/lib/list-search'
import { CHAT_SEARCH_IS_VALUES } from '@maskin/shared'
import { Search, X } from 'lucide-react'
import { type KeyboardEvent, type Ref, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface Suggestion {
	/** What the list shows. */
	label: string
	/** What replaces the word being typed. */
	insert: string
	hint?: string
}

const MAX_SUGGESTIONS = 8

/** The words the suggestion list offers for the operator being typed. */
export function suggestionsFor(
	token: OperatorToken | null,
	text: string,
	{ agents, teams }: { agents: string[]; teams: string[] },
): Suggestion[] {
	if (text === '') {
		return SEARCH_OPERATOR_HINTS.map((h) => ({ label: h.token, insert: h.token, hint: h.hint }))
	}
	if (!token) return []
	const partial = token.partial.toLowerCase()
	const prefix = `${token.operator}:`
	const pool =
		token.operator === 'is'
			? [...CHAT_SEARCH_IS_VALUES]
			: token.operator === 'team'
				? teams
				: agents
	return pool
		.filter((name) => name.toLowerCase().startsWith(partial) && name.toLowerCase() !== partial)
		.slice(0, MAX_SUGGESTIONS)
		.map((name) => {
			const word = /\s/.test(name) ? `"${name}"` : name
			return { label: `${prefix}${name}`, insert: `${prefix}${word}` }
		})
}

/**
 * The list's search input. Empty with focus it lists the operators with a hint each; typing one
 * (from:, with:, team:, is:) suggests agents, teams or states. Choosing a suggestion swaps the
 * word being typed. The words themselves go to the server as typed.
 *
 * Typing @ opens the menu instead: one section for each filter the list has. Show comes from the
 * list (`showSection`), Team and With are read from, and written to, the search string: a finished
 * with: or team: token is a pill inside the field, so picking a person and typing
 * "with:Strategist " are the same thing. The field shows the pills and the other words.
 */
export function ChatSearchField({
	workspaceId,
	value,
	onChange,
	onFocusChange,
	inputRef,
	className,
	wrapperClassName,
	inputClassName,
	children,
	showSection,
}: {
	workspaceId: string
	value: string
	onChange: (next: string) => void
	onFocusChange?: (focused: boolean) => void
	inputRef?: Ref<HTMLInputElement>
	/** The label wrapping the icon and input. */
	className?: string
	/** The box the suggestion list hangs from; sets how much room the field takes. */
	wrapperClassName?: string
	inputClassName?: string
	children?: React.ReactNode
	/** The list's Show filter (Unread, Working, Later, Archived), as the @ menu's first section. */
	showSection?: ListSection
}) {
	const { t } = useTranslation('chats')
	const [focused, setFocused] = useState(false)
	const [active, setActive] = useState(0)
	const listId = useId()
	const { data: actors } = useActors(workspaceId)
	// Teams are the tags on chats already loaded for the list (same query, so no extra request).
	const { data: chats } = useConversationsInfinite(workspaceId, {
		scope: 'priority',
		hide_quiet: true,
	})
	const agents = useMemo(
		() => (actors ?? []).filter((a) => a.type === 'agent').map((a) => a.name),
		[actors],
	)
	const everyone = useMemo(() => (actors ?? []).map((a) => a.name), [actors])
	const teams = useMemo(
		() =>
			[
				...new Set(
					(chats?.pages ?? []).flatMap((p) => p.conversations.flatMap((c) => c.tags ?? [])),
				),
			].sort(),
		[chats],
	)

	// The string is the state: finished with: and team: tokens show as pills, the rest is the words.
	const { pills: tokens, text } = useMemo(() => splitChatQuery(value), [value])
	// Tokens a pick adds while the menu rewrites the text, written out with the next change.
	const queued = useRef<string[]>([])
	const commit = (nextText: string) => {
		const extra = queued.current.splice(0).map((raw) => ({ raw }))
		onChange(composeChatQuery([...tokens, ...extra], nextText))
		setActive(0)
	}

	const tokenSection = (
		operator: ChatPillOperator,
		heading: string,
		options: ListSection['options'],
	): ListSection => ({
		id: operator,
		heading,
		options,
		selected: tokens
			.filter((t) => t.operator === operator)
			.map((t) => options.find((o) => o.id.toLowerCase() === t.value.toLowerCase())?.id ?? t.value),
		onSelect: (id) => queued.current.push(chatToken(operator, id)),
		onRemove: (id) => onChange(withoutChatPill(value, operator, id)),
	})
	const sections = (() => {
		const people = actors ?? []
		const withOptions = people.map((a) => ({
			id: a.name,
			label: a.name,
			actor: { id: a.id, name: a.name, type: a.type === 'agent' ? 'agent' : 'human' } as ListActor,
		}))
		const teamOptions = teams.map((t) => ({ id: t, label: t }))
		return [
			...(showSection ? [showSection] : []),
			...(teamOptions.length > 0
				? [tokenSection('team', t('chatSearchField.team'), teamOptions)]
				: []),
			...(withOptions.length > 0
				? [tokenSection('with', t('chatSearchField.with'), withOptions)]
				: []),
		]
	})()
	const pills = listPills(sections)
	const menu = useListSearchMenu({ text, sections, onTextChange: commit })
	const hasContent = value !== '' || pills.length > 0

	const token = operatorBeingTyped(text)
	const suggestions = useMemo(
		() =>
			suggestionsFor(token, text, {
				agents: token?.operator === 'agent' ? agents : everyone,
				teams,
			}),
		[token, text, agents, everyone, teams],
	)
	const open = focused && suggestions.length > 0

	const removePill = (pill: { sectionId: string; optionId: string }) => {
		sections.find((s) => s.id === pill.sectionId)?.onRemove(pill.optionId)
	}

	const choose = (s: Suggestion) => {
		// An empty field takes the operator itself; a typed one swaps the word being typed.
		const next = text === '' ? s.insert : `${text.slice(0, token?.start ?? text.length)}${s.insert}`
		commit(/[:@]$/.test(next) ? next : `${next} `)
	}

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.nativeEvent.isComposing) return
		const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
		if (menu.open) {
			if (menu.rows.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
				e.preventDefault()
				menu.move(e.key === 'ArrowDown' ? 1 : -1)
				return
			}
			if (menu.rows.length > 0 && (e.key === 'Enter' || e.key === 'Tab') && plain) {
				e.preventDefault()
				menu.pickActive()
				return
			}
			if (e.key === 'Escape') {
				e.preventDefault()
				menu.dismiss()
				return
			}
		}
		if (e.key === 'Backspace' && pills.length > 0) {
			const { selectionStart, selectionEnd } = e.currentTarget
			const last = pills[pills.length - 1]
			if (selectionStart === 0 && selectionEnd === 0 && last) {
				e.preventDefault()
				removePill(last)
				return
			}
		}
		if (open && e.key === 'ArrowDown') {
			e.preventDefault()
			setActive((i) => (i + 1) % suggestions.length)
		} else if (open && e.key === 'ArrowUp') {
			e.preventDefault()
			setActive((i) => (i - 1 + suggestions.length) % suggestions.length)
		} else if (open && e.key === 'Enter' && text !== '') {
			e.preventDefault()
			choose(suggestions[Math.min(active, suggestions.length - 1)])
		}
	}

	return (
		<div className={cn('relative min-w-0 flex-1', wrapperClassName)}>
			<label className={className}>
				<Search size={14} aria-hidden className="shrink-0" />
				<ListSearchPills pills={pills} onRemove={removePill} />
				<input
					ref={inputRef}
					type="search"
					role="combobox"
					aria-expanded={open || menu.open}
					aria-controls={menu.open ? menu.listboxId : listId}
					aria-autocomplete="list"
					aria-activedescendant={
						menu.open ? menu.activeId : open ? `${listId}-${active}` : undefined
					}
					value={text}
					onChange={(e) => commit(e.target.value)}
					onKeyDown={onKeyDown}
					onFocus={() => {
						setFocused(true)
						onFocusChange?.(true)
					}}
					onBlur={() => {
						setFocused(false)
						onFocusChange?.(false)
					}}
					placeholder={
						pills.length > 0 ? t('chatSearchField.addWords') : t('chatSearchField.searchChats')
					}
					aria-label={t('chatSearchField.searchChats')}
					className={cn(inputClassName, '[&::-webkit-search-cancel-button]:hidden')}
				/>
				{hasContent ? (
					<button
						type="button"
						aria-label={t('chatSearchField.clearSearch')}
						onClick={(e) => {
							e.preventDefault()
							// The Show pill is the list's own filter, so the X lets it go with the words and tokens.
							for (const id of showSection?.selected ?? []) showSection?.onRemove(id)
							onChange('')
							setActive(0)
							e.currentTarget.parentElement?.querySelector('input')?.focus()
						}}
						className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:text-foreground max-[1024.02px]:size-11"
					>
						<X aria-hidden="true" className="size-3.5" />
					</button>
				) : null}
			</label>
			{children}
			<ListSearchMenu menu={menu} className="absolute top-full right-0 left-0 mt-1" />
			{open ? (
				// biome-ignore lint/a11y/useFocusableInteractive: a combobox listbox keeps focus in the input and points at the active option
				<ul
					id={listId}
					// biome-ignore lint/a11y/useSemanticElements: a select cannot hold hints or open under a search field
					// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the combobox pattern needs a listbox here
					role="listbox"
					aria-label={t('chatSearchField.searchOperators')}
					className="absolute top-full right-0 left-0 z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
				>
					{suggestions.map((s, i) => (
						// biome-ignore lint/a11y/useFocusableInteractive: options are reached through aria-activedescendant on the input
						<li
							key={s.label}
							id={`${listId}-${i}`}
							// biome-ignore lint/a11y/useSemanticElements: an option element only exists inside a select
							// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the combobox pattern needs options in the listbox
							role="option"
							aria-selected={i === active}
							// Mouse down, not click: the input must not lose focus first, or the list closes.
							onMouseDown={(e) => {
								e.preventDefault()
								choose(s)
							}}
							className={cn(
								'flex cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5 text-[13px]',
								i === active && 'bg-accent',
							)}
						>
							<span className="font-medium text-foreground">{s.label}</span>
							{s.hint ? <span className="truncate text-muted-foreground">{s.hint}</span> : null}
						</li>
					))}
				</ul>
			) : null}
		</div>
	)
}
