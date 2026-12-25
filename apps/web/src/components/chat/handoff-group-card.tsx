import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import { useDuration } from '@/hooks/use-duration'
import type { SpawnedSession } from '@/lib/api'
import { cn } from '@/lib/cn'
import { formatDurationMs } from '@/lib/format-duration'
import { failureText, handoffTitle, statusToPill, threadPill } from '@/lib/handed-off-strip'
import type { TFunction } from 'i18next'
import { ChevronDown } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

function stateWord(
	t: TFunction,
	label: 'QUEUED' | 'WORKING' | 'DONE' | 'FAILED' | 'WAITING',
): string {
	switch (label) {
		case 'QUEUED':
			return t('handoffGroupCard.queued')
		case 'WORKING':
			return t('handoffGroupCard.working')
		case 'DONE':
			return t('handoffGroupCard.done')
		case 'FAILED':
			return t('handoffGroupCard.failed')
		case 'WAITING':
			return t('handoffGroupCard.waiting')
	}
}

interface HandoffGroupCardProps {
	sessions: SpawnedSession[]
	onViewThread: (sessionId: string) => void
}

/**
 * Every handoff of one message in one card, a two-line row each: the agent's avatar, the task,
 * the state in words and how long it took. A row that waits for you or failed is open, with the
 * question or the reason and View session. Any other row opens on a tap to show the whole task.
 * One handoff is the same card with no header line.
 */
export function HandoffGroupCard({ sessions, onViewThread }: HandoffGroupCardProps) {
	const { t } = useTranslation('chats')
	const visible = sessions.filter((s) => statusToPill(s.status) !== null)
	if (visible.length === 0) return null
	const working = visible.filter((s) => statusToPill(s.status) === 'WORKING').length
	return (
		<section
			data-testid="handoff-group-card"
			aria-label={t('handoffGroupCard.handedToAgents', { count: visible.length })}
			className="min-w-0 overflow-hidden rounded-xl border border-border bg-card"
		>
			{visible.length > 1 ? (
				<p className="eyebrow border-b border-border-subtle px-3 py-2">
					{working > 0
						? t('handoffGroupCard.handedToAgentsWorking', { count: visible.length, working })
						: t('handoffGroupCard.handedToAgents', { count: visible.length })}
				</p>
			) : null}
			<ul className="m-0 flex list-none flex-col p-0">
				{visible.map((session) => (
					<HandoffRow key={session.id} session={session} onViewThread={onViewThread} />
				))}
			</ul>
		</section>
	)
}

function HandoffRow({
	session,
	onViewThread,
}: {
	session: SpawnedSession
	onViewThread: (sessionId: string) => void
}) {
	const { t } = useTranslation('chats')
	const pill = statusToPill(session.status)
	const display = threadPill(session.status, session.awaiting !== null)
	const needsYou = display?.label === 'WAITING' || display?.label === 'FAILED'
	// Waiting and failed rows are open from the start; the person's own tap wins once made.
	const [toggled, setToggled] = useState<boolean | null>(null)
	const open = toggled ?? needsYou
	const detailId = useId()
	const running = useDuration(pill === 'WORKING' ? session.startedAt : null)
	const elapsed =
		pill === 'DONE' && session.durationMs && session.durationMs > 0
			? formatDurationMs(session.durationMs)
			: pill === 'WORKING'
				? running
				: null
	if (!pill || !display) return null
	const task = handoffTitle(session.actionPrompt, session.actorName)
	const word = stateWord(t, display.label)
	const failed = display.label === 'FAILED'
	const question = session.awaiting?.question.questions[0]?.question

	return (
		<li className="border-b border-border-subtle last:border-b-0">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={detailId}
				aria-label={t('handoffGroupCard.rowLabel', {
					name: session.actorName,
					task,
					state: word.toLowerCase(),
				})}
				onClick={() => setToggled(!open)}
				className="flex min-h-12 w-full items-center gap-2.5 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
			>
				<ActorAvatar
					id={session.actorId}
					name={session.actorName}
					type="agent"
					size="sm"
					className="size-[22px] shrink-0"
				/>
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="truncate text-[13px] font-semibold text-foreground">{task}</span>
					<span className="truncate text-[13px] text-muted-foreground">
						{session.currentActivity && pill === 'WORKING'
							? session.currentActivity
							: session.actorName}
						{elapsed ? ` · ${elapsed}` : ''}
					</span>
				</span>
				<span
					className={cn(
						'shrink-0 rounded px-1.5 py-1 font-mono text-[10px] font-bold uppercase leading-none tracking-wider',
						display.className,
					)}
				>
					{word}
				</span>
				<ChevronDown
					size={14}
					aria-hidden
					className={cn(
						'shrink-0 text-muted-foreground transition-transform',
						open && 'rotate-180',
					)}
				/>
			</button>
			{open ? (
				<div id={detailId} className="flex flex-col gap-2 px-3 pb-3 pl-[46px]">
					{question ? <p className="text-[13px] text-foreground">{question}</p> : null}
					{failed ? (
						<p className="text-[13px] text-destructive">{failureText(session.result)}</p>
					) : null}
					{!question && !failed ? (
						<p className="whitespace-pre-wrap break-words text-[13px] text-foreground">
							{session.actionPrompt}
						</p>
					) : null}
					{pill === 'DONE' && typeof session.result === 'string' && session.result ? (
						<p className="line-clamp-4 text-[13px] text-muted-foreground">{session.result}</p>
					) : null}
					<div>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => onViewThread(session.id)}
						>
							{t('handoffGroupCard.viewSession')}
						</Button>
					</div>
				</div>
			) : null}
		</li>
	)
}
