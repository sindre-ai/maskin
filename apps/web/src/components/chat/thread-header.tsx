import { AgentCallButton } from '@/components/agents/agent-call-button'
import { LiveCapsule } from '@/components/agents/live-call-surface'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
	flattenMessagesOldestFirst,
	useConversation,
	useConversationMessages,
} from '@/hooks/use-conversation'
import { useUpdateConversation, useUpdateConversationMe } from '@/hooks/use-conversations'
import { useLoop } from '@/hooks/use-loops'
import { useIsMobile } from '@/hooks/use-mobile'
import { trackNavItemClicked } from '@/lib/analytics'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { copyChatLink } from '@/lib/copy-chat-link'
import { errorSentence } from '@/lib/error-sentence'
import { useVoiceCallView } from '@/lib/voice-call-view'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	Copy,
	EyeOff,
	Link2,
	Maximize2,
	Minimize2,
	MoreHorizontal,
	PanelRight,
	Pencil,
	Pin,
	Search,
	Users,
	X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ParticipantsPopover } from './participants-popover'

interface ThreadHeaderProps {
	workspaceId: string
	conversationId: string
	/** Right-rail Overview (Threads + Produced tabs). The toggle mounts iff the
	 *  route passes a handler, which it does when either tab's flag is on. */
	overviewOpen?: boolean
	/** Something changed since the Overview was last open: pulses a dot. */
	overviewHasNew?: boolean
	/** How many reply threads in this chat have replies the person has not seen (the Threads tab and its unread dot). */
	unreadThreadCount?: number
	onToggleOverview?: () => void
	/** Opens the search bar under the header; the menu gets Search in chat. */
	onSearch?: () => void
}

const LOOP_CHIP_MAX = 24

/**
 * Two stacked rows (mockup 559–612): the title row carries navigation and
 * window controls, the meta row carries the participants pill and the
 * pin/archive state toggles. A single row collapsed the title to a few pixels
 * at 768px once the fixed-width controls were laid out beside it.
 */
export function ThreadHeader({
	workspaceId,
	conversationId,
	overviewOpen = false,
	overviewHasNew = false,
	unreadThreadCount = 0,
	onToggleOverview,
	onSearch,
}: ThreadHeaderProps) {
	const { t } = useTranslation('chats')
	const { data: conversation } = useConversation(conversationId, workspaceId)
	const messagesQuery = useConversationMessages(conversationId, workspaceId)
	const isMobile = useIsMobile()
	const navigate = useNavigate()
	const { wide } = useSearch({ from: '/_authed/$workspaceId/chats' })
	const updateMe = useUpdateConversationMe(workspaceId)
	const updateConversation = useUpdateConversation(workspaceId)
	const loopId = conversation?.loop_id ?? null
	// Call mounts only for a thread with exactly one agent participant: a
	// multi-agent call is v2, and with two agents there is no single agent for
	// the button to mean.
	const voiceAgent = useMemo(() => {
		const agents = (conversation?.participants ?? []).filter((p) => p.actorType === 'agent')
		const only = agents.length === 1 ? agents[0] : null
		return only ? { id: only.actorId, name: only.actorName, type: only.actorType } : null
	}, [conversation?.participants])
	// The one agent of a one-agent chat, whose page the title opens.
	const singleAgent = useMemo(() => {
		const agents = (conversation?.participants ?? []).filter((p) => p.actorType === 'agent')
		return agents.length === 1 ? (agents[0] ?? null) : null
	}, [conversation?.participants])
	const liveCall = useVoiceCallView()
	const { data: loop } = useLoop(loopId ?? '', workspaceId)
	const [isEditingTitle, setIsEditingTitle] = useState(false)
	const [titleDraft, setTitleDraft] = useState('')
	const renameButtonRef = useRef<HTMLButtonElement>(null)
	// Set when Search in chat is picked, and read once the menu has closed. The bar opens from
	// there rather than from the item, so its field mounts after the menu has let go of focus.
	const searchPickedRef = useRef(false)
	// Set by Enter and Esc only, so a blur-commit never pulls focus back.
	const returnFocusToTitle = useRef(false)

	// The title button only mounts once the input is gone, so focus moves after the render.
	useEffect(() => {
		if (isEditingTitle || !returnFocusToTitle.current) return
		returnFocusToTitle.current = false
		renameButtonRef.current?.focus()
	}, [isEditingTitle])

	const handleClose = () => {
		navigate({ to: '/$workspaceId/chats', params: { workspaceId }, search: (prev) => prev })
	}

	const toggleWide = () => {
		navigate({
			to: '/$workspaceId/chats/$conversationId',
			params: { workspaceId, conversationId },
			search: (prev: { wide?: boolean }) => ({ ...prev, wide: prev.wide ? undefined : true }),
		})
	}

	const startEditingTitle = () => {
		if (!conversation) return
		setTitleDraft(conversation.title)
		setIsEditingTitle(true)
	}

	const commitTitle = () => {
		const next = titleDraft.trim()
		setIsEditingTitle(false)
		if (!conversation || next.length === 0 || next === conversation.title) return
		updateConversation.mutate({ id: conversationId, data: { title: next } })
	}

	const handleLoopChipClick = () => {
		if (!loopId) return
		trackNavItemClicked({ item_key: 'loop_chip', source: 'top-nav' })
		navigate({
			to: '/$workspaceId/loops/$loopId',
			params: { workspaceId, loopId },
		})
	}

	const handleCopyConversation = async () => {
		trackNavItemClicked({ item_key: 'copy_conversation', source: 'top-nav' })
		const messages = flattenMessagesOldestFirst(messagesQuery.data).filter(
			// User + agent turns only — system rows (resume banners, activity, etc.)
			// aren't part of the copied transcript. `kind === 'message'` is the
			// server-side guard on chat turns.
			(m) => m.kind === 'message' && (m.actorType === 'human' || m.actorType === 'agent'),
		)
		const text = messages.map((m) => `${m.actorName}: ${m.content}`).join('\n\n')
		try {
			await navigator.clipboard.writeText(text)
			toast.success(t('threadHeader.copiedMessages', { count: messages.length }))
		} catch {
			toast.error(t('threadHeader.failedToCopyConversation'))
		}
	}

	const handleMarkUnread = () => {
		trackNavItemClicked({ item_key: 'mark_unread', source: 'top-nav' })
		updateMe.mutate(
			{ id: conversationId, data: { mark_unread: true } },
			{
				onSuccess: () => toast.success(t('threadHeader.markedUnread')),
				onError: (err) =>
					toast.error(errorSentence(err, t('threadHeader.couldntMarkUnreadTryAgain'))),
			},
		)
	}

	if (!conversation) {
		return <div className="flex h-14 shrink-0 items-center px-[var(--chat-gut)]" />
	}

	const participants = conversation.participants
	const visibleAvatars = participants.slice(0, 3)
	const overflowCount = participants.length - visibleAvatars.length
	const loopName = loop?.name ?? null
	const loopLabel = loopName
		? loopName.length > LOOP_CHIP_MAX
			? `${loopName.slice(0, LOOP_CHIP_MAX - 1)}…`
			: loopName
		: null

	// "Strategist, Developer and you": everyone but the viewer by name, then "you".
	// The tile counts the agents in the room, or shows the one agent's initials.
	const self = getStoredActor()
	const others = participants.filter((p) => p.actorId !== self?.id)
	const includesSelf = participants.some((p) => p.actorId === self?.id)
	const names = others.map((p) => p.actorName)
	const roster = includesSelf
		? names.length > 0
			? t('threadHeader.namesAndYou', { names: names.join(', ') })
			: t('threadHeader.you')
		: names.join(', ')
	const agentCount = participants.filter((p) => p.actorType === 'agent').length
	const tileLabel = String(agentCount || participants.length)
	// A running agent is said once, on the working row in the thread: the line under the title
	// shows people only, with no status word.
	const iconButton =
		'size-8 shrink-0 rounded-full bg-secondary text-foreground hover:bg-secondary/70 pointer-coarse:size-11'
	const tip = (label: string, node: ReactNode) => (
		<Tooltip>
			<TooltipTrigger asChild>{node}</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	)

	return (
		<div
			data-testid="thread-header"
			className={cn(
				'flex shrink-0 items-center gap-x-3 pr-4 pl-[var(--chat-gut)] md:pr-6',
				// One 56px row at every width; the title and the people button wrap inside it, not the row.
				'h-14 flex-nowrap',
			)}
		>
			{/* Below lg the thread replaces the list, so the way back is always there. */}
			{tip(
				t('threadHeader.backToChats'),
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="-ml-2 size-8 shrink-0 pointer-coarse:size-11 lg:hidden"
					onClick={handleClose}
					aria-label={t('threadHeader.backToConversations')}
				>
					<ArrowLeft size={16} />
				</Button>,
			)}
			<span className="hidden shrink-0 lg:block">
				{singleAgent ? (
					<ActorAvatar
						name={singleAgent.actorName}
						type="agent"
						id={singleAgent.actorId}
						size="md"
						className="size-[34px]"
					/>
				) : (
					<span
						aria-hidden
						className="grid size-[34px] place-items-center rounded-[10px] bg-secondary text-xs font-bold text-foreground"
					>
						{tileLabel}
					</span>
				)}
			</span>
			<div className="min-w-[10rem] flex-1">
				{isEditingTitle ? (
					<Input
						autoFocus
						value={titleDraft}
						onChange={(e) => setTitleDraft(e.target.value)}
						onBlur={commitTitle}
						onKeyDown={(e) => {
							// An Enter that confirms an IME candidate is not a rename.
							if (e.nativeEvent.isComposing || e.key === 'Process') return
							if (e.key === 'Enter') {
								e.preventDefault()
								returnFocusToTitle.current = true
								commitTitle()
							} else if (e.key === 'Escape') {
								e.preventDefault()
								returnFocusToTitle.current = true
								setIsEditingTitle(false)
							}
						}}
						maxLength={200}
						aria-label={t('threadHeader.conversationTitle')}
						className="h-7 min-w-0 text-base font-semibold"
					/>
				) : (
					<h2 className="truncate text-base font-semibold leading-tight">
						{/* Click the title to rename it in place; the agent's page opens from its avatar. */}
						<button
							ref={renameButtonRef}
							type="button"
							onClick={startEditingTitle}
							title={t('threadHeader.clickToRename')}
							aria-label={t('threadHeader.renameConversationTitle', { title: conversation.title })}
							className="max-w-full cursor-text truncate rounded-md px-1 py-0.5 -mx-1 text-left hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{conversation.title}
						</button>
						{conversation.pinned ? (
							<Pin
								size={12}
								fill="currentColor"
								aria-label={t('threadHeader.pinned')}
								className="ml-1 inline shrink-0 text-muted-foreground"
							/>
						) : null}
					</h2>
				)}
				<div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
					{/* On touch the tap area is 44px tall; the negative margins keep the header row at its height. */}
					<ParticipantsPopover
						workspaceId={workspaceId}
						conversationId={conversationId}
						participants={participants}
						createdBy={conversation.createdBy}
					>
						<button
							type="button"
							className="inline-flex min-w-0 items-center gap-1 truncate rounded-md text-left underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-mt-1.5 pointer-coarse:-mb-[22px] pointer-coarse:min-h-11"
							aria-label={t('threadHeader.participantsManage', { count: participants.length })}
						>
							<Users size={12} aria-hidden className="shrink-0" />
							<span className="truncate">{roster}</span>
						</button>
					</ParticipantsPopover>
					{loopId && loopLabel ? (
						<Tooltip>
							<TooltipTrigger asChild>
								<button
									type="button"
									onClick={handleLoopChipClick}
									aria-label={t('threadHeader.flowName', { name: loopName ?? loopLabel })}
									className="hidden h-[22px] shrink-0 items-center rounded-full border border-border bg-card px-2 text-[11px] font-semibold text-foreground hover:border-[color:var(--border-strong)] hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
								>
									{loopLabel}
								</button>
							</TooltipTrigger>
							<TooltipContent>{loopName ?? loopLabel}</TooltipContent>
						</Tooltip>
					) : null}
				</div>
			</div>
			{liveCall ? (
				<LiveCapsule />
			) : voiceAgent ? (
				<AgentCallButton
					agent={voiceAgent}
					variant="thread"
					tooltip={t('threadHeader.talkLiveWithThisChat')}
				/>
			) : null}
			<DropdownMenu>
				{tip(
					t('threadHeader.more'),
					<DropdownMenuTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className={iconButton}
							aria-label={t('threadHeader.moreActions')}
						>
							<MoreHorizontal size={16} />
						</Button>
					</DropdownMenuTrigger>,
				)}
				<DropdownMenuContent
					align="end"
					onCloseAutoFocus={(e) => {
						if (!searchPickedRef.current) return
						searchPickedRef.current = false
						// Keep focus off the trigger, and open the bar only now: while the menu is still
						// up its focus handling takes focus back, so a field that mounted sooner lost it
						// and the first typed words went nowhere.
						e.preventDefault()
						onSearch?.()
					}}
				>
					<DropdownMenuItem onSelect={startEditingTitle}>
						<Pencil size={14} />
						<span>{t('threadHeader.renameConversation')}</span>
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={handleCopyConversation}>
						<Copy size={14} />
						<span>{t('threadHeader.copyWholeConversation')}</span>
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => void copyChatLink()}>
						<Link2 size={14} />
						<span>{t('threadHeader.copyLink')}</span>
					</DropdownMenuItem>
					{onSearch ? (
						<DropdownMenuItem
							onSelect={() => {
								searchPickedRef.current = true
							}}
						>
							<Search size={14} />
							<span>{t('threadHeader.searchInChat')}</span>
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						onSelect={() =>
							updateMe.mutate({ id: conversationId, data: { pinned: !conversation.pinned } })
						}
					>
						<Pin size={14} fill={conversation.pinned ? 'currentColor' : 'none'} />
						<span>{conversation.pinned ? t('threadHeader.unpin') : t('threadHeader.pin')}</span>
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={handleMarkUnread}>
						<EyeOff size={14} />
						<span>{t('threadHeader.markUnread')}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						onSelect={() =>
							updateMe.mutate({ id: conversationId, data: { archived: !conversation.archived } })
						}
					>
						{conversation.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
						<span>
							{conversation.archived ? t('threadHeader.unarchive') : t('threadHeader.archive')}
						</span>
					</DropdownMenuItem>
					{isMobile ? null : (
						<DropdownMenuItem onSelect={toggleWide} className="max-lg:hidden">
							{wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
							<span>
								{wide
									? t('threadHeader.showConversationList')
									: t('threadHeader.hideConversationList')}
							</span>
						</DropdownMenuItem>
					)}
					<DropdownMenuItem onSelect={handleClose}>
						<X size={14} />
						<span>{t('threadHeader.closeConversation')}</span>
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{/* Overview toggle: one entry point for the right rail's Threads and
			    Produced tabs. A count of the threads with news sits on its corner; the dot pulses while something has changed since the
			    pane was last open — a handoff started or finished, a new output. */}
			{onToggleOverview ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							onClick={onToggleOverview}
							aria-pressed={overviewOpen}
							aria-label={
								overviewOpen
									? t('threadHeader.closeOverview')
									: unreadThreadCount > 0
										? t('threadHeader.threadsWithNewReplies', { count: unreadThreadCount })
										: t('threadHeader.openOverview')
							}
							className={cn(
								'relative inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
								iconButton,
								overviewOpen &&
									'bg-brand-subtle text-brand-subtle-foreground hover:bg-brand-subtle',
							)}
						>
							<PanelRight size={16} aria-hidden />
							{unreadThreadCount > 0 && !overviewOpen ? (
								<span
									aria-hidden
									data-testid="threads-unread-count"
									className="absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-brand px-1 text-[10px] leading-none font-bold tabular-nums text-brand-foreground ring-2 ring-background"
								>
									{unreadThreadCount > 9 ? '9+' : unreadThreadCount}
								</span>
							) : overviewHasNew ? (
								<output
									className="absolute top-1 right-1 flex h-2 w-2"
									aria-label={t('threadHeader.newActivity')}
								>
									<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-75 motion-reduce:animate-none" />
									<span className="relative inline-flex h-2 w-2 rounded-full bg-brand" />
								</output>
							) : null}
						</button>
					</TooltipTrigger>
					<TooltipContent>
						{overviewOpen ? t('threadHeader.hideOverview') : t('threadHeader.showOverviewPressP')}
					</TooltipContent>
				</Tooltip>
			) : null}
		</div>
	)
}
