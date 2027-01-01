import { ActorAvatar } from '@/components/shared/actor-avatar'
import { useActors } from '@/hooks/use-actors'
import { useObject } from '@/hooks/use-objects'
import type { NextStep } from '@/lib/api'
import { cn } from '@/lib/cn'
import { COPENHAGEN_TIME_ZONE } from '@/lib/cron'
import i18n from '@/lib/i18n'
import { uiLocale } from '@/lib/ui-language'
import type { ContinuationStopReason, NextStepContinuation } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Trans, useTranslation } from 'react-i18next'

/** True when an open step is past its due time. A blocked step waits on something named. */
export function isNextStepOverdue(step: Pick<NextStep, 'status' | 'due_at'>, now = Date.now()) {
	return step.status === 'open' && new Date(step.due_at).getTime() < now
}

const STOP_PHRASES: Record<ContinuationStopReason, (detail: string | null) => string | null> = {
	done: () => i18n.t('objects:detail.nextStep.stop.done'),
	blocked_on_person: (d) =>
		i18n.t('objects:detail.nextStep.stop.blockedOnPerson', {
			who: d ?? i18n.t('objects:detail.nextStep.stop.aPerson'),
		}),
	blocked_on_object: (d) =>
		i18n.t('objects:detail.nextStep.stop.blockedOnObject', {
			what: d ?? i18n.t('objects:detail.nextStep.stop.anotherItem'),
		}),
	waiting_with_reason: (d) =>
		d
			? i18n.t('objects:detail.nextStep.stop.waitingFor', { reason: d })
			: i18n.t('objects:detail.nextStep.stop.waiting'),
	cap_in_a_row: () => i18n.t('objects:detail.nextStep.stop.capInARow'),
	cap_per_day: () => i18n.t('objects:detail.nextStep.stop.capPerDay'),
	cap_cost: () => i18n.t('objects:detail.nextStep.stop.capCost'),
	nothing_changed: () => i18n.t('objects:detail.nextStep.stop.nothingChanged'),
	paused: () => i18n.t('objects:detail.nextStep.stop.paused'),
	not_applicable: () => null,
}

/** The one line under the next step: how often the platform started the agent today, and why it last stopped. */
export function continuationLine(c: NextStepContinuation | null | undefined): string | null {
	if (!c) return null
	const parts: string[] = []
	if (c.sessions_today > 0) {
		parts.push(i18n.t('objects:detail.nextStep.ranToday', { count: c.sessions_today }))
	}
	const phrase = c.last_stop_reason ? STOP_PHRASES[c.last_stop_reason](c.last_stop_detail) : null
	if (phrase) parts.push(i18n.t('objects:detail.nextStep.lastStopped', { phrase }))
	return parts.length > 0 ? parts.join(' ') : null
}

function formatDue(iso: string): string {
	return new Date(iso).toLocaleString(uiLocale('en-GB'), {
		timeZone: COPENHAGEN_TIME_ZONE,
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	})
}

/**
 * `<NextStepBlock>` — the Now card: what happens next on this object, who does it and when.
 * Renders NOTHING when the object has no open or blocked step. It sits under the open question
 * and above the Done when row. An overdue date shows in the warning colour; a blocked step
 * carries a warning icon and says what it waits on.
 */
export function NextStepBlock({
	step,
	continuation,
	workspaceId,
}: {
	step: NextStep | null | undefined
	continuation?: NextStepContinuation | null
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const { data: actors } = useActors(workspaceId, { enabled: !!step })
	const line = continuationLine(continuation)
	if (!step) {
		return line ? (
			<p data-continuation className="mt-3 text-[11.5px] leading-[1.45] text-muted-foreground">
				{line}
			</p>
		) : null
	}

	const owner = actors?.find((a) => a.id === step.owner_id)
	const overdue = isNextStepOverdue(step)

	return (
		<section
			aria-label={t('detail.nextStep.nextStep')}
			data-next-step
			data-overdue={overdue ? 'true' : undefined}
			className="mt-3 rounded-xl border border-border-subtle bg-surface-sunken px-3 py-2.5"
		>
			<p className="text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground">
				{t('detail.nextStep.nextStep')}
			</p>
			<p className="mt-1 text-[13px] leading-[1.45] text-foreground">{step.action}</p>
			<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
				{owner && (
					<span className="inline-flex items-center gap-1.5">
						<ActorAvatar
							id={owner.id}
							name={owner.name}
							type={owner.type}
							size="sm"
							className="size-4 shrink-0 text-[7.5px]"
						/>
						{owner.name}
					</span>
				)}
				<span className={cn(overdue && 'font-medium text-warning')}>
					<Trans
						i18nKey={overdue ? 'detail.nextStep.overdue' : 'detail.nextStep.due'}
						ns="objects"
						values={{ when: formatDue(step.due_at) }}
						components={{ time: <time dateTime={step.due_at} /> }}
					/>
				</span>
			</div>
			{step.status === 'blocked' && <BlockedOn step={step} workspaceId={workspaceId} />}
			{line && (
				<p data-continuation className="mt-1.5 text-[11.5px] leading-[1.45] text-muted-foreground">
					{line}
				</p>
			)}
		</section>
	)
}

function BlockedOn({ step, workspaceId }: { step: NextStep; workspaceId: string }) {
	const { t } = useTranslation('objects')
	const { data: actors } = useActors(workspaceId, { enabled: !!step.blocked_on_actor_id })
	const { data: blocker } = useObject(step.blocked_on_object_id ?? '', {
		enabled: !!step.blocked_on_object_id,
	})

	let waitingOn: ReactNode = null
	if (step.blocked_on_object_id) {
		waitingOn = (
			<Link
				to="/$workspaceId/objects/$objectId"
				params={{ workspaceId, objectId: step.blocked_on_object_id }}
				className="font-medium text-foreground hover:text-brand"
			>
				{blocker?.title ?? t('detail.nextStep.anotherItem')}
			</Link>
		)
	} else if (step.blocked_on_actor_id) {
		waitingOn = (
			<span className="font-medium text-foreground">
				{actors?.find((a) => a.id === step.blocked_on_actor_id)?.name ??
					t('detail.nextStep.anAnswer')}
			</span>
		)
	} else if (step.blocked_on_decision_comment_id !== null) {
		waitingOn = (
			<span className="font-medium text-foreground">{t('detail.nextStep.aDecision')}</span>
		)
	}

	return (
		<p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-[1.45] text-muted-foreground">
			<TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-warning" />
			<span className="min-w-0">
				<Trans
					i18nKey="detail.nextStep.blocked"
					ns="objects"
					components={{ waiting: waitingOn ?? <span /> }}
				/>
				{step.blocked_reason ? `: ${step.blocked_reason}` : ''}
			</span>
		</p>
	)
}
