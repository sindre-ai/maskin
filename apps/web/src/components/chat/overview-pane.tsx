import { ComputersPane } from '@/components/chat/computers-pane'
import { type LinkedFocus, LinkedPane } from '@/components/chat/linked-pane'
import { ReplyThreadList } from '@/components/chat/replies/reply-thread-list'
import { ThreadsPane } from '@/components/chat/threads-pane'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { LinkedItem } from '@/hooks/use-conversation-linked'
import type { ProducedFileItem, ProducedObjectItem } from '@/hooks/use-conversation-produced'
import { useChatHeaderThreads } from '@/lib/chat-header-threads'
import { cn } from '@/lib/cn'
import { Hand, Layers, MessageSquare, Monitor, X } from 'lucide-react'

/** 'replies' is the reply threads of this chat (flag chat-header-threads); 'threads' is background sessions. */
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
	/** The chat-page-v2 drawer: Items, Background, Computers; tabs stay while a session is open. */
	v2?: boolean
	className?: string
}

function CountPill({ n }: { n: number }) {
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
	v2 = false,
	className,
}: OverviewPaneProps) {
	const redesign = useChatHeaderThreads()
	const threadOpen = tab === 'threads' && openSessionId !== null
	// A produced item that a message also links to is one item, not two.
	const linkedKeys = new Set(linkedItems.map((i) => `${i.kind}:${i.id}`))
	const itemsCount =
		linkedItems.length +
		producedObjects.filter((o) => !linkedKeys.has(`object:${o.entityId}`)).length +
		producedFiles.filter((f) => !linkedKeys.has(`file:${f.fileId}`)).length

	const itemsTab = (
		<TabsTrigger value="produced" className="gap-1">
			{v2 ? null : <Layers size={13} aria-hidden />}
			Items
			<CountPill n={itemsCount} />
		</TabsTrigger>
	)

	return (
		<div
			className={cn('flex h-full min-h-0 w-full flex-col bg-surface-sunken', className)}
			aria-label="Overview"
		>
			{threadOpen && !v2 ? null : (
				<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
					<Tabs
						value={tab}
						onValueChange={(v) => onTabChange(v as OverviewTab)}
						className="min-w-0 overflow-x-auto"
					>
						<TabsList>
							{redesign ? (
								<TabsTrigger value="replies" className="gap-1">
									<MessageSquare size={13} aria-hidden />
									Threads
									{unreadReplyThreads > 0 ? <CountPill n={unreadReplyThreads} /> : null}
								</TabsTrigger>
							) : null}
							{v2 ? itemsTab : null}
							<TabsTrigger value="threads" className="gap-1">
								{v2 ? null : <Hand size={13} aria-hidden />}
								{v2 ? 'Background' : 'Background sessions'}
								<CountPill n={threadsCount} />
							</TabsTrigger>
							{v2 ? null : itemsTab}
							<TabsTrigger value="computers" className="gap-1">
								{v2 ? null : <Monitor size={13} aria-hidden />}
								Computers
								<CountPill n={computersCount} />
							</TabsTrigger>
						</TabsList>
					</Tabs>
					{v2 ? (
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="ghost"
									size="icon"
									className="size-8 shrink-0 rounded-full pointer-coarse:size-11"
									onClick={onClose}
									aria-label="Close Overview"
								>
									<X size={14} />
								</Button>
							</TooltipTrigger>
							<TooltipContent>Close · P</TooltipContent>
						</Tooltip>
					) : (
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="h-6 w-6"
							onClick={onClose}
							aria-label="Close Overview"
						>
							<X size={14} />
						</Button>
					)}
				</div>
			)}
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
					onClose={v2 ? undefined : onClose}
					v2={v2}
					className="min-h-0 flex-1"
				/>
			) : tab === 'computers' ? (
				<ComputersPane
					workspaceId={workspaceId}
					conversationId={conversationId}
					v2={v2}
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
