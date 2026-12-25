import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogClose,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Separator } from '@/components/ui/separator'
import type { ActorListItem, NotificationResponse } from '@/lib/api'
import { Check, Clock, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export type AskResponse = 'approve' | 'hold'

interface AskPanelProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	title: string
	subtitle?: string
	/** needs_input notifications scoped to the current selection (any status). */
	asks: NotificationResponse[]
	actorsById: Map<string, ActorListItem>
	onRespond: (id: string, response: AskResponse) => void
}

type DoneState = 'approved' | 'held' | 'dismissed' | 'resolved'

const DONE_KEYS: Record<DoneState, string> = {
	approved: 'home.asks.done.approved',
	held: 'home.asks.done.held',
	dismissed: 'home.asks.done.dismissed',
	resolved: 'home.asks.done.resolved',
}

function doneState(notification: NotificationResponse, override?: AskResponse): DoneState {
	const response = override ?? notification.metadata?.response
	if (response === 'approve') return 'approved'
	if (response === 'hold') return 'held'
	if (notification.status === 'dismissed') return 'dismissed'
	return 'resolved'
}

function DonePill({
	notification,
	override,
}: { notification: NotificationResponse; override?: AskResponse }) {
	const { t } = useTranslation('leftovers')
	const state = doneState(notification, override)
	const tone =
		state === 'approved'
			? 'border-transparent bg-success/15 text-success'
			: state === 'held'
				? 'border-transparent bg-warning/10 text-warning'
				: 'border-transparent bg-muted text-muted-foreground'
	const Icon = state === 'approved' ? Check : state === 'held' ? Clock : undefined
	return (
		<span
			className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${tone}`}
		>
			{Icon && <Icon className="size-3" />}
			{t(DONE_KEYS[state])}
		</span>
	)
}

export function AskPanel({
	open,
	onOpenChange,
	title,
	subtitle,
	asks,
	actorsById,
	onRespond,
}: AskPanelProps) {
	const { t } = useTranslation('leftovers')
	// Optimistically record which way a human answered so the done label is
	// correct the instant a button is pressed, before the refetch lands.
	const [localResponse, setLocalResponse] = useState<Record<string, AskResponse>>({})

	const isDone = (a: NotificationResponse) => localResponse[a.id] != null || a.status !== 'pending'
	const pendingAsks = asks.filter((a) => !isDone(a))
	const resolvedAsks = asks.filter(isDone)
	const pendingCount = pendingAsks.length

	const handleRespond = (a: NotificationResponse, response: AskResponse) => {
		setLocalResponse((prev) => ({ ...prev, [a.id]: response }))
		onRespond(a.id, response)
	}

	const handleApproveAll = () => {
		for (const a of pendingAsks) handleRespond(a, 'approve')
	}

	const askText = (a: NotificationResponse) => a.content ?? a.title
	const actorName = (a: NotificationResponse) =>
		actorsById.get(a.sourceActorId)?.name ?? t('home.asks.agent')

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent className="sm:max-w-lg">
				<ResponsiveDialogHeader className="flex flex-row items-start justify-between gap-4">
					<div className="space-y-1">
						<ResponsiveDialogTitle className="text-base">{title}</ResponsiveDialogTitle>
						{subtitle && (
							<ResponsiveDialogDescription className="text-xs text-muted-foreground">
								{subtitle}
							</ResponsiveDialogDescription>
						)}
					</div>
					<ResponsiveDialogClose asChild>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
							aria-label={t('home.asks.close')}
						>
							<X className="size-4" />
						</Button>
					</ResponsiveDialogClose>
				</ResponsiveDialogHeader>

				<Separator />

				{asks.length === 0 ? (
					<EmptyState
						title={t('home.asks.empty.title')}
						description={t('home.asks.empty.description')}
					/>
				) : (
					<ul className="min-h-0 divide-y divide-border">
						{pendingAsks.map((a) => (
							<li key={a.id} className="flex items-start gap-3 py-3">
								<ActorAvatar
									name={actorName(a)}
									type="agent"
									id={a.sourceActorId}
									size="sm"
									className="mt-0.5"
								/>
								<div className="min-w-0 flex-1">
									<p className="truncate text-sm font-medium leading-tight">{actorName(a)}</p>
									<p className="mt-0.5 text-sm leading-snug text-muted-foreground">{askText(a)}</p>
								</div>
								<div className="flex shrink-0 items-center gap-1.5">
									<Button type="button" size="sm" onClick={() => handleRespond(a, 'approve')}>
										<Check className="mr-1 size-3" />
										{t('home.asks.approve')}
									</Button>
								</div>
							</li>
						))}
						{resolvedAsks.map((a) => (
							<li key={a.id} className="flex items-start gap-3 py-3">
								<ActorAvatar
									name={actorName(a)}
									type="agent"
									id={a.sourceActorId}
									size="sm"
									className="mt-0.5"
								/>
								<div className="min-w-0 flex-1">
									<p className="truncate text-sm font-medium leading-tight">{actorName(a)}</p>
									<p className="mt-0.5 text-sm leading-snug text-muted-foreground">{askText(a)}</p>
								</div>
								<DonePill notification={a} override={localResponse[a.id]} />
							</li>
						))}
					</ul>
				)}

				<ResponsiveDialogFooter className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
					{pendingCount > 1 ? (
						<Button type="button" size="sm" variant="outline" onClick={handleApproveAll}>
							{t('home.asks.approveAll', { total: pendingCount })}
						</Button>
					) : (
						<span aria-hidden="true" />
					)}
					<span className="text-xs text-muted-foreground">
						{pendingCount > 0 ? t('home.asks.footerPending') : t('home.asks.footerDone')}
					</span>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
