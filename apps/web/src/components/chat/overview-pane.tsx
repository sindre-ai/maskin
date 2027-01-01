import { ComputersPane } from '@/components/chat/computers-pane'
import { type LinkedFocus, LinkedPane } from '@/components/chat/linked-pane'
import { ReplyThreadList } from '@/components/chat/replies/reply-thread-list'
import { ThreadsPane } from '@/components/chat/threads-pane'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { LinkedItem } from '@/hooks/use-conversation-linked'
import type { ProducedFileItem, ProducedObjectItem } from '@/hooks/use-conversation-produced'
import { cn } from '@/lib/cn'
import { MessageSquare, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** 'replies' is the reply threads of this chat (the reply threads of this chat); 'threads' is background sessions. */
export type OverviewTab = 'replies' | 'threads' | 'produced' | 'computers'

interface OverviewPaneProps {
	workspaceId: string
	conversationId: string
	tab: OverviewTab
	onTabChange: (tab: OverviewTab) => void
	threadsCount: number
	/** Reply threads in this chat with news; the Threads tab carries it. */
	unreadReplyThreads?: number
	/** How many agents in the chat have a computer to show. */
	computersCount: number
	/** Session open in the Threads tab; null shows the list. */
	openSessionId: string | null
	onOpenSession: (sessionId: string | null) => void
	producedObjects: ProducedObjectItem[]
	producedFiles: ProducedFileItem[]
	producedLoading: boolean
	linkedItems: LinkedItem[]
	/** The item a card asked the drawer to show; highlighted and expanded in the Items tab. */
	linkedFocus: LinkedFocus | null
	onFocusConsumed: () => void
	onJumpToMessage: (messageId: number) => void
	onClose: () => void
	className?: string
}

/** Tighter than the default tab so Threads, Items, Background and Computers fit the 400px rail. */
const TAB_CLASS = 'gap-1 px-2 text-[13px]'

function CountPill({ n }: { n: number }) {
	// A zero says nothing and costs the strip width it needs to fit the four tabs.
	if (n <= 0) return null
	return (
		<span className="ml-1 inline-flex min-w-[16px] items-center justify-center rounded-full bg-muted px-1 text-[10px] font-bold text-muted-foreground">
			{n}
		</span>
	)
}

/**
 * The chat's right rail: one pane, three tabs. Threads lists what the chat handed
 * off to other agents (and opens any of them as a thread); Items lists what the
 * chat's messages link to plus the objects and files its sessions made. A thread
 * open in the Threads tab takes over the whole pane with its own back / close header.
 */
export function OverviewPane({
	workspaceId,
	conversationId,
	tab,
	onTabChange,
	threadsCount,
	unreadReplyThreads = 0,
	computersCount,
	openSessionId,
	onOpenSession,
	producedObjects,
	producedFiles,
	producedLoading,
	linkedItems,
	linkedFocus,
	onFocusConsumed,
	onJumpToMessage,
	onClose,
	className,
}: OverviewPaneProps) {
	const { t } = useTranslation('chats')
	// A produced item that a message also links to is one item, not two.
	const linkedKeys = new Set(linkedItems.map((i) => `${i.kind}:${i.id}`))
	const itemsCount =
		linkedItems.length +
		producedObjects.filter((o) => !linkedKeys.has(`object:${o.entityId}`)).length +
		producedFiles.filter((f) => !linkedKeys.has(`file:${f.fileId}`)).length

	const itemsTab = (
		<TabsTrigger value="produced" className={TAB_CLASS}>
			{t('overviewPane.items')}
			<CountPill n={itemsCount} />
		</TabsTrigger>
	)

	return (
		<div
			className={cn('flex h-full min-h-0 w-full flex-col bg-surface-sunken', className)}
			aria-label={t('overviewPane.overview')}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
				<Tabs
					value={tab}
					onValueChange={(v) => onTabChange(v as OverviewTab)}
					className="min-w-0 overflow-x-auto"
				>
					<TabsList className="w-max">
						<TabsTrigger value="replies" className={TAB_CLASS}>
							<MessageSquare size={13} aria-hidden />
							{t('overviewPane.threads')}
							{unreadReplyThreads > 0 ? <CountPill n={unreadReplyThreads} /> : null}
						</TabsTrigger>
						{itemsTab}
						<TabsTrigger value="threads" className={TAB_CLASS}>
							{t('overviewPane.background')}
							<CountPill n={threadsCount} />
						</TabsTrigger>
						<TabsTrigger value="computers" className={TAB_CLASS}>
							{t('overviewPane.computers')}
							<CountPill n={computersCount} />
						</TabsTrigger>
					</TabsList>
				</Tabs>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8 shrink-0 rounded-full pointer-coarse:size-11"
							onClick={onClose}
							aria-label={t('overviewPane.closeOverview')}
						>
							<X size={14} />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t('overviewPane.closeP')}</TooltipContent>
				</Tooltip>
			</div>
			{tab === 'replies' ? (
				<ReplyThreadList
					workspaceId={workspaceId}
					conversationId={conversationId}
					className="pt-2"
				/>
			) : tab === 'threads' ? (
				<ThreadsPane
					workspaceId={workspaceId}
					conversationId={conversationId}
					openSessionId={openSessionId}
					onOpenSession={onOpenSession}
					className="min-h-0 flex-1"
				/>
			) : tab === 'computers' ? (
				<ComputersPane
					workspaceId={workspaceId}
					conversationId={conversationId}
					className="min-h-0 flex-1"
				/>
			) : (
				<LinkedPane
					workspaceId={workspaceId}
					conversationId={conversationId}
					items={linkedItems}
					producedObjects={producedObjects}
					producedFiles={producedFiles}
					producedLoading={producedLoading}
					focus={linkedFocus}
					onFocusConsumed={onFocusConsumed}
					onJumpToMessage={onJumpToMessage}
					className="min-h-0 flex-1"
				/>
			)}
		</div>
	)
}
