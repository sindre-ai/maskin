import { COMPUTER_DONE_MESSAGE } from '@/components/chat/computer-request-card'
import { ExpandableDesktop } from '@/components/desktop/expandable-desktop'
import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import { useComputerActivity } from '@/hooks/use-computer-activity'
import {
	flattenMessagesOldestFirst,
	useConversation,
	useConversationMessages,
	useSendMessage,
} from '@/hooks/use-conversation'
import type { MessageResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { FileText, Monitor, Terminal } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * What an agent is waiting on the person to do on its computer: the task of its latest
 * request, unless a person has written in the chat since. Writing in the chat is how a
 * request is answered, by Done on the card or in this pane, or by simply saying so.
 */
export function pendingComputerTasks(messages: MessageResponse[]): Map<string, string> {
	const pending = new Map<string, string>()
	for (const m of messages) {
		const task = m.metadata?.computer_request?.task
		if (m.actorType === 'agent' && task) pending.set(m.actorId, task)
		else if (m.actorType === 'human') pending.clear()
	}
	return pending
}

/** What one agent ran and read in this chat, newest last. */
function ComputerActivity({
	workspaceId,
	conversationId,
	agentId,
	agentName,
}: { workspaceId: string; conversationId: string; agentId: string; agentName: string }) {
	const { t } = useTranslation('chats')
	const { rows, isLoading, hasEarlier, isLoadingEarlier, showEarlier } = useComputerActivity(
		workspaceId,
		conversationId,
		agentId,
	)
	const headingId = `computer-activity-${agentId}`
	return (
		<section aria-labelledby={headingId} className="mt-2 flex min-w-0 flex-col gap-2">
			<h3 id={headingId} className="text-[13px] font-bold">
				{t('computersPane.activity')}
			</h3>
			{hasEarlier ? (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="self-start max-md:h-11"
					disabled={isLoadingEarlier}
					onClick={showEarlier}
				>
					{t('computersPane.showEarlier')}
				</Button>
			) : null}
			{rows.length > 0 ? (
				<ul className="flex list-none flex-col gap-0.5">
					{rows.map((row) => {
						const Icon = row.kind === 'command' ? Terminal : FileText
						return (
							<li key={row.id} className="flex items-start gap-2.5 rounded-lg px-1 py-1.5">
								<Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
								<span className="min-w-0 flex-1 text-[12.5px]">
									{row.sentence}
									<span className="block truncate font-mono text-[10.5px] text-muted-foreground">
										{row.detail}
									</span>
								</span>
								<RelativeTime
									date={row.at}
									format="clock"
									className="shrink-0 font-mono text-[10.5px] text-muted-foreground"
								/>
							</li>
						)
					})}
				</ul>
			) : isLoading ? (
				<output className="block" aria-label={t('computersPane.loadingActivity')}>
					<ListSkeleton rows={2} />
				</output>
			) : (
				<div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-[12.5px] text-muted-foreground">
					{t('computersPane.nothingYetCommandsAndFiles', { name: agentName })}
				</div>
			)}
		</section>
	)
}

/**
 * The right rail's Computers tab: a small live view of each agent's computer in the
 * chat. A line above each view says who has control, with one button to switch it; taking
 * control opens the view large. When the agent asked for help, Done takes that button's place.
 * Under the view, an Activity list shows the commands the agent ran and the files it read.
 */
export function ComputersPane({
	workspaceId,
	conversationId,
	className,
}: { workspaceId: string; conversationId: string; className?: string }) {
	const { t } = useTranslation('chats')
	const {
		data: conversation,
		isLoading,
		isError,
		refetch,
	} = useConversation(conversationId, workspaceId)
	const { data } = useConversationMessages(conversationId, workspaceId)
	const sendMessage = useSendMessage(conversationId, workspaceId)
	const pending = useMemo(() => pendingComputerTasks(flattenMessagesOldestFirst(data)), [data])
	const agents = (conversation?.participants ?? []).filter((p) => p.actorType === 'agent')

	return (
		<div
			className={cn('flex min-h-0 flex-col gap-4 overflow-y-auto px-4 py-4', className)}
			aria-label={t('computersPane.computers')}
		>
			{isLoading ? (
				<output className="block" aria-label={t('computersPane.loadingComputers')}>
					<ListSkeleton rows={3} />
				</output>
			) : isError && !conversation ? (
				<div className="flex flex-col items-start gap-2">
					<p className="text-[13px] text-muted-foreground">
						{t('computersPane.couldntLoadComputers')}
					</p>
					<Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
						{t('computersPane.tryAgain')}
					</Button>
				</div>
			) : agents.length === 0 ? (
				<EmptyState
					title={t('computersPane.noComputersYet')}
					description={t('computersPane.whenAnAgentJoinsThis')}
				/>
			) : (
				agents.map((agent) => {
					const task = pending.get(agent.actorId)
					return (
						<section key={agent.actorId} className="flex min-w-0 flex-col gap-2">
							{task ? (
								<div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
									<Monitor className="mt-0.5 size-4 shrink-0" aria-hidden />
									<p className="min-w-0 break-words text-xs text-muted-foreground">
										<span className="font-medium text-foreground">
											{t('computersPane.needsYourHelp', { name: agent.actorName })}
										</span>{' '}
										{task}
									</p>
								</div>
							) : null}
							<ExpandableDesktop
								workspaceId={workspaceId}
								agentId={agent.actorId}
								agentName={agent.actorName}
								from="chat_computers_pane"
								controlLine
								actions={
									task ? (
										<Button
											type="button"
											size="sm"
											className="max-md:h-11"
											disabled={sendMessage.isPending}
											onClick={() =>
												sendMessage.mutate({
													content: COMPUTER_DONE_MESSAGE,
													metadata: { hidden_from_chat: true },
												})
											}
										>
											{t('computersPane.done')}
										</Button>
									) : undefined
								}
							/>
							<ComputerActivity
								workspaceId={workspaceId}
								conversationId={conversationId}
								agentId={agent.actorId}
								agentName={agent.actorName}
							/>
						</section>
					)
				})
			)}
		</div>
	)
}
