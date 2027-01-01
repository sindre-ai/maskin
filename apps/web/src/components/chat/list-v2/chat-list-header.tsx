import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/cn'
import type { ListSection } from '@/lib/list-search'
import { focusField, usePageSearchShortcut } from '@/lib/page-search-shortcut'
import { Link } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChatSearchField } from './chat-search-field'

/**
 * The list column's head for the new list. Desktop: the "Chats" title, a search that is a round icon
 * until it has focus or text, the Display button and New chat. Below md the shared nav row carries the
 * title and New chat, so only search and the menu are drawn here.
 */
export function ChatListHeader({
	display,
	query,
	onQueryChange,
	workspaceId,
	titled,
	pageTitle = true,
	showSection,
}: {
	query: string
	onQueryChange: (next: string) => void
	workspaceId: string
	/** Draw the title and New chat here (desktop); false leaves them to the nav row. */
	titled: boolean
	/** The title is the page's h1. False on the new-chat screen. */
	pageTitle?: boolean
	/** The Display button: Group by and the filters. */
	display: ReactNode
	/** The Show filter for the search's @ menu. */
	showSection?: ListSection
}) {
	const { t } = useTranslation('chats')
	const searchRef = useRef<HTMLInputElement>(null)
	const [focused, setFocused] = useState(false)
	usePageSearchShortcut(() => focusField(searchRef.current))
	const expanded = focused || query !== ''
	const menu = display

	if (!titled) {
		return (
			<div className="flex flex-none items-start gap-2 px-4 pt-3 pb-3 lg:pl-7">
				<ChatSearchField
					workspaceId={workspaceId}
					value={query}
					onChange={onQueryChange}
					inputRef={searchRef}
					showSection={showSection}
					className="flex h-[34px] w-full min-w-0 items-center gap-2 rounded-full bg-secondary px-3 text-muted-foreground max-md:min-h-11 pointer-coarse:min-h-11"
					inputClassName="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
				/>
				{menu}
			</div>
		)
	}
	const newChat = (
		<Button
			asChild
			size="icon"
			className="size-8 rounded-full"
			aria-label={t('chatListHeader.newChat')}
		>
			<Link to="/$workspaceId/chats/new" params={{ workspaceId }}>
				<Plus size={14} strokeWidth={2.6} aria-hidden />
			</Link>
		</Button>
	)
	const Heading = pageTitle ? 'h1' : 'h2'
	return (
		<div className="flex flex-none items-center gap-2 pr-5 pb-4 pl-7">
			<Heading
				className={cn('page-title min-w-0 flex-1 truncate', expanded && 'sr-only flex-none')}
			>
				{t('chatListHeader.chats')}
			</Heading>
			<ChatSearchField
				workspaceId={workspaceId}
				value={query}
				onChange={onQueryChange}
				onFocusChange={setFocused}
				inputRef={searchRef}
				showSection={showSection}
				wrapperClassName={expanded ? 'flex-1' : 'w-8 flex-none'}
				className={cn(
					'flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-full bg-background px-[9px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]',
					expanded && 'cursor-text',
				)}
				inputClassName="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
			/>
			<div className={cn('flex flex-none items-center gap-2', expanded && 'hidden')}>
				{menu}
				<Tooltip>
					<TooltipTrigger asChild>{newChat}</TooltipTrigger>
					<TooltipContent>{t('chatListHeader.newChat')}</TooltipContent>
				</Tooltip>
			</div>
		</div>
	)
}
