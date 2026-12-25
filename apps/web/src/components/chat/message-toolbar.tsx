import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { MessageReaction } from '@/lib/api'
import { cn } from '@/lib/cn'
import { hasReacted } from '@/lib/message-reactions'
import { Copy, MessageSquareReply, MoreHorizontal, Pencil, RotateCcw } from 'lucide-react'
import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { ReactButton } from './message-reactions'

/** The three quick reactions the toolbar shows. The picker behind Add reaction keeps all five. */
export const TOOLBAR_REACTIONS = ['👍', '✅', '👀'] as const

const BUTTON_CLASS =
	'inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-expanded:bg-muted aria-expanded:text-foreground'

/** One 28px button with a tooltip that shows on hover and on keyboard focus. */
function ToolbarButton({
	label,
	onClick,
	disabled,
	pressed,
	children,
	buttonRef,
}: {
	label: string
	onClick: () => void
	disabled?: boolean
	pressed?: boolean
	children: React.ReactNode
	buttonRef?: Ref<HTMLButtonElement>
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					ref={buttonRef}
					type="button"
					onClick={onClick}
					disabled={disabled}
					aria-label={label}
					aria-pressed={pressed}
					className={cn(BUTTON_CLASS, pressed && 'bg-brand-subtle text-foreground')}
				>
					{children}
				</button>
			</TooltipTrigger>
			<TooltipContent className="px-2 py-1 text-[11.5px]">{label}</TooltipContent>
		</Tooltip>
	)
}

/**
 * The one toolbar for a hovered or focused message on web (design spec section 19): three quick
 * reactions, Add reaction, Reply in thread, Copy, Edit (your own) and More. It sits above the
 * message row, so an idle message reserves no room for it and the bar never covers the message
 * text (design check, 20 Dec: floating over the bubble hid the first line). It shows on hover and
 * when focus is inside the message, and stays up while the picker or the More menu is open. A touch
 * screen never shows it: the always-visible row stays there.
 *
 * An idle toolbar is invisible (opacity and pointer-events), never display none: a display none
 * button cannot take focus, so a keyboard user could never reach it and focus-within would never
 * open it.
 *
 * Every action is optional, so one toolbar serves your own messages and everyone else's. More
 * keeps today's items (asking the agents to answer again) and nothing new.
 */
export function MessageToolbar({
	reactions,
	onToggleReaction,
	canReact,
	canWrite,
	onReply,
	onCopy,
	onEdit,
	editButtonRef,
	onRetry,
	retryPending,
	retryLabel,
	pickerOpen,
	onPickerOpenChange,
	menuOpen,
	onMenuOpenChange,
	className,
}: {
	reactions: MessageReaction[] | undefined
	onToggleReaction: (emoji: string) => void
	canReact: boolean
	canWrite: boolean
	onReply?: () => void
	onCopy?: () => void
	/** Your own message only. */
	onEdit?: () => void
	editButtonRef?: Ref<HTMLButtonElement>
	onRetry?: () => void
	retryPending?: boolean
	retryLabel: string
	pickerOpen: boolean
	onPickerOpenChange: (open: boolean) => void
	menuOpen: boolean
	onMenuOpenChange: (open: boolean) => void
	className?: string
}) {
	const { t } = useTranslation('chats')
	if (!canReact && !onReply && !onCopy && !onEdit && !onRetry) return null
	return (
		<TooltipProvider delayDuration={300}>
			<div
				role="toolbar"
				aria-label={t('messageToolbar.messageActions')}
				className={cn(
					// Sits on the message's top edge, not over it. `-mb-px` overlaps that edge by
					// one pixel so the pointer can travel from the message to the bar without
					// crossing a gap where the group stops being hovered and the bar vanishes.
					'absolute right-0 bottom-full z-10 -mb-px flex items-center gap-0.5 rounded-[10px] border border-border bg-popover p-0.5 shadow-sm',
					// Invisible until the message is hovered or holds focus. Not display none, so Tab can
					// still reach the buttons. A touch screen keeps its own row and drops this one.
					'pointer-events-none opacity-0',
					'group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
					'any-pointer-coarse:hidden pointer-coarse:hidden',
					(pickerOpen || menuOpen) && 'pointer-events-auto opacity-100',
					className,
				)}
			>
				{canReact
					? TOOLBAR_REACTIONS.map((emoji) => {
							const mine = hasReacted(reactions, emoji)
							return (
								<ViewerTooltip key={emoji}>
									<ToolbarButton
										label={
											mine
												? t('messageToolbar.takeBackEmoji', { emoji })
												: t('messageToolbar.reactWithEmoji', { emoji })
										}
										pressed={mine}
										disabled={!canWrite}
										onClick={() => onToggleReaction(emoji)}
									>
										<span aria-hidden className="text-sm leading-none">
											{emoji}
										</span>
									</ToolbarButton>
								</ViewerTooltip>
							)
						})
					: null}
				{canReact ? (
					<ViewerTooltip>
						<ReactButton
							reactions={reactions}
							onToggle={onToggleReaction}
							disabled={!canWrite}
							onOpenChange={onPickerOpenChange}
							className={BUTTON_CLASS}
							iconSize={15}
						/>
					</ViewerTooltip>
				) : null}
				{onReply ? (
					<ToolbarButton label={t('messageToolbar.replyInThread')} onClick={onReply}>
						<MessageSquareReply size={15} aria-hidden />
					</ToolbarButton>
				) : null}
				{onCopy ? (
					<ToolbarButton label={t('messageToolbar.copyText')} onClick={onCopy}>
						<Copy size={15} aria-hidden />
					</ToolbarButton>
				) : null}
				{onEdit ? (
					<ViewerTooltip>
						<ToolbarButton
							label={t('messageToolbar.editMessage')}
							onClick={onEdit}
							disabled={!canWrite}
							buttonRef={editButtonRef}
						>
							<Pencil size={15} aria-hidden />
						</ToolbarButton>
					</ViewerTooltip>
				) : null}
				{onRetry ? (
					<ViewerTooltip>
						<DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									aria-label={t('messageToolbar.more')}
									disabled={!canWrite}
									className={BUTTON_CLASS}
								>
									<MoreHorizontal size={15} aria-hidden />
								</button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" side="bottom">
								<DropdownMenuItem disabled={retryPending || !canWrite} onSelect={onRetry}>
									<RotateCcw aria-hidden /> {retryLabel}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</ViewerTooltip>
				) : null}
			</div>
		</TooltipProvider>
	)
}
