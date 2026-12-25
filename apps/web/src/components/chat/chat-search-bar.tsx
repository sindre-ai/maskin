import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { flattenMessagesOldestFirst, useConversationMessages } from '@/hooks/use-conversation'
import { findChatMatches } from '@/lib/chat-search'
import { ChevronDown, ChevronUp, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** Older pages are pulled in while a search runs, up to this many, so it finds more than the screen holds. */
const MAX_PAGES = 30

/**
 * Search in one chat: a bar under the header with "3 of 12", older and newer, and Done. It reads the
 * messages the chat has loaded and loads older pages while a word is typed, so the count settles
 * once the whole chat is read. Enter and the arrows step through the matches, newest first.
 */
export function ChatSearchBar({
	workspaceId,
	conversationId,
	onJump,
	onClose,
}: {
	workspaceId: string
	conversationId: string
	/** Scrolls the chat to this message. */
	onJump: (messageId: number) => void
	onClose: () => void
}) {
	const { t } = useTranslation('chats')
	const [query, setQuery] = useState('')
	const { data, hasNextPage, isFetchingNextPage, fetchNextPage } = useConversationMessages(
		conversationId,
		workspaceId,
	)
	const matches = useMemo(
		() => findChatMatches(flattenMessagesOldestFirst(data), query),
		[data, query],
	)
	const pages = data?.pages.length ?? 0
	const reading = query.trim().length > 0 && hasNextPage && pages < MAX_PAGES
	// Which match is shown, counted from the newest (1 is the newest). Reset with the word.
	const [position, setPosition] = useState(1)
	// A jump is owed after a new word or a step. It waits for a match to exist, so a word that
	// only matches in older pages still scrolls once those pages have loaded.
	const jumpOwed = useRef(false)
	const inputRef = useRef<HTMLInputElement>(null)

	useEffect(() => {
		inputRef.current?.focus()
	}, [])
	useEffect(() => {
		if (reading && !isFetchingNextPage) void fetchNextPage()
	}, [reading, isFetchingNextPage, fetchNextPage])

	const total = matches.length
	const current = total === 0 ? null : matches[total - Math.min(position, total)]
	// Jump when the owed jump has a match to go to, not on each message that arrives.
	// biome-ignore lint/correctness/useExhaustiveDependencies: onJump is read; the match, step and word are the triggers
	useEffect(() => {
		if (!jumpOwed.current || current == null) return
		jumpOwed.current = false
		onJump(current)
	}, [current, position, query])

	const step = (direction: 'older' | 'newer') => {
		if (total === 0) return
		jumpOwed.current = true
		setPosition((p) => {
			const next = direction === 'older' ? p + 1 : p - 1
			return next > total ? 1 : next < 1 ? total : next
		})
	}
	const shown = total === 0 ? 0 : Math.min(position, total)
	const status =
		query.trim().length === 0
			? ''
			: total === 0
				? reading
					? t('chatSearchBar.searching')
					: t('chatSearchBar.noMatches')
				: t('chatSearchBar.shownOfTotal', { shown, total: `${total}${reading ? '+' : ''}` })

	return (
		<search
			aria-label={t('chatSearchBar.searchInChat')}
			className="flex items-center gap-2 px-[var(--chat-gut)] pb-2"
			onKeyDown={(e) => {
				if (e.key === 'Escape') {
					e.preventDefault()
					onClose()
				}
			}}
		>
			<div className="relative min-w-0 flex-1">
				<Search
					size={14}
					aria-hidden
					className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
				/>
				<Input
					ref={inputRef}
					value={query}
					onChange={(e) => {
						setQuery(e.target.value)
						setPosition(1)
						jumpOwed.current = true
					}}
					onKeyDown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault()
							step(e.shiftKey ? 'newer' : 'older')
						}
					}}
					placeholder={t('chatSearchBar.searchInThisChat')}
					aria-label={t('chatSearchBar.searchInThisChat')}
					className="h-8 rounded-full bg-secondary pl-8 text-[13px] pointer-coarse:h-11"
				/>
			</div>
			<output
				aria-live="polite"
				className="min-w-[4.5rem] shrink-0 text-center text-xs text-muted-foreground tabular-nums"
			>
				{status}
			</output>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-8 shrink-0 rounded-full pointer-coarse:size-11"
						onClick={() => step('older')}
						disabled={total === 0}
						aria-label={t('chatSearchBar.olderMatch')}
					>
						<ChevronUp size={14} />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t('chatSearchBar.olderMatchEnter')}</TooltipContent>
			</Tooltip>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-8 shrink-0 rounded-full pointer-coarse:size-11"
						onClick={() => step('newer')}
						disabled={total === 0}
						aria-label={t('chatSearchBar.newerMatch')}
					>
						<ChevronDown size={14} />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t('chatSearchBar.newerMatchShiftEnter')}</TooltipContent>
			</Tooltip>
			<Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={onClose}>
				{t('chatSearchBar.done')}
			</Button>
		</search>
	)
}
