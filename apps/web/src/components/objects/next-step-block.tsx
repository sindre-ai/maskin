import { ActorAvatar } from '@/components/shared/actor-avatar'
import { useActors } from '@/hooks/use-actors'
import { useObject } from '@/hooks/use-objects'
import type { NextStep } from '@/lib/api'
import { cn } from '@/lib/cn'
import { COPENHAGEN_TIME_ZONE } from '@/lib/cron'
import type { ContinuationStopReason, NextStepContinuation } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

/** True when an open step is past its due time. A blocked step waits on something named. */
export function isNextStepOverdue(step: Pick<NextStep, 'status' | 'due_at'>, now = Date.now()) {
	return step.status === 'open' && new Date(step.due_at).getTime() < now
}

const STOP_PHRASES: Record<ContinuationStopReason, (detail: string | null) => string | null> = {
	done: () => 'nothing left to do',
	blocked_on_person: (d) => `waiting on ${d ?? 'a person'}`,
	blocked_on_object: (d) => `waiting on ${d ?? 'another item'}`,
	waiting_with_reason: (d) => (d ? `waiting for ${d}` : 'waiting'),
	cap_in_a_row: () => 'reached the limit of runs in a row',
	cap_per_day: () => 'reached the daily run limit',
	cap_cost: () => 'reached the daily cost limit',
	nothing_changed: () => 'the last runs changed nothing',
	paused: () => 'the agent is paused',
	not_applicable: () => null,
}

/** Stop reasons that still say something useful next to an open or blocked step: a limit or a pause. */
const LIMIT_STOP_REASONS: ReadonlySet<ContinuationStopReason> = new Set([
	'cap_in_a_row',
	'cap_per_day',
	'cap_cost',
	'paused',
])

/**
 * The one line under the next step: how often the platform started the agent today, and why it last stopped.
 * Beside an open or blocked step (`hasStep`) the stop part shows only for a limit or a pause; the other
 * reasons (nothing left to do, waiting on someone) would contradict the step card.
 */
export function continuationLine(
	c: NextStepContinuation | null | undefined,
	{ hasStep = false }: { hasStep?: boolean } = {},
): string | null {
	if (!c) return null
	const parts: string[] = []
	if (c.sessions_today > 0) {
		parts.push(`Ran ${c.sessions_today} ${c.sessions_today === 1 ? 'time' : 'times'} today.`)
	}
	const reason = c.last_stop_reason
	const showStop = reason && (!hasStep || LIMIT_STOP_REASONS.has(reason))
	const phrase = reason && showStop ? STOP_PHRASES[reason](c.last_stop_detail) : null
	if (phrase) parts.push(`Last stopped: ${phrase}.`)
	return parts.length > 0 ? parts.join(' ') : null
}

function formatDue(iso: string): string {
	return new Date(iso).toLocaleString('en-GB', {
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
	const { data: actors } = useActors(workspaceId, { enabled: !!step })
	const blockedTarget = useBlockedTarget(step, workspaceId)
	const line = continuationLine(continuation, { hasStep: !!step })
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
			aria-label="Next step"
			data-next-step
			data-overdue={overdue ? 'true' : undefined}
			className="mt-3 rounded-xl border border-border-subtle bg-surface-sunken px-3 py-2.5"
		>
			<p className="text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground">
				Next step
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
					{overdue ? 'Overdue · ' : 'Due '}
					<time dateTime={step.due_at}>{formatDue(step.due_at)}</time>
				</span>
				{blockedTarget && (
					<span className="inline-flex items-center gap-1 font-medium text-foreground">
						<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
						{blockedTarget.objectId && blockedTarget.repeated ? (
							// The line below is hidden, so the marker keeps the link to the blocking item.
							<Link
								to="/$workspaceId/objects/$objectId"
								params={{ workspaceId, objectId: blockedTarget.objectId }}
								className="hover:text-brand"
							>
								Blocked
							</Link>
						) : (
							'Blocked'
						)}
					</span>
				)}
			</div>
			{blockedTarget && <BlockedOn step={step} target={blockedTarget} workspaceId={workspaceId} />}
			{line && (
				<p data-continuation className="mt-1.5 text-[11.5px] leading-[1.45] text-muted-foreground">
					{line}
				</p>
			)}
		</section>
	)
}

/** True when the action text already says who or what the step waits on. */
function actionNames(action: string, name: string | null | undefined): boolean {
	return !!name && action.toLowerCase().includes(name.toLowerCase())
}

/**
 * What a blocked step waits on, and whether the action text already says so. `repeated` means the
 * "waiting on" part would only repeat the action, so the extra line drops it.
 */
function useBlockedTarget(step: NextStep | null | undefined, workspaceId: string) {
	const isBlocked = step?.status === 'blocked'
	const { data: actors } = useActors(workspaceId, {
		enabled: isBlocked && !!step?.blocked_on_actor_id,
	})
	const { data: blocker } = useObject(step?.blocked_on_object_id ?? '', {
		enabled: isBlocked && !!step?.blocked_on_object_id,
	})
	if (!step || !isBlocked) return null

	if (step.blocked_on_object_id) {
		return {
			label: blocker?.title ?? 'another item',
			known: !!blocker,
			repeated: actionNames(step.action, blocker?.title),
			objectId: step.blocked_on_object_id,
		}
	}
	if (step.blocked_on_actor_id) {
		const name = actors?.find((a) => a.id === step.blocked_on_actor_id)?.name
		return {
			label: name ?? 'an answer',
			known: !!name,
			repeated: actionNames(step.action, name),
			objectId: null,
		}
	}
	if (step.blocked_on_decision_comment_id !== null) {
		return {
			label: 'a decision',
			known: true,
			repeated: /\bdecision\b/i.test(step.action),
			objectId: null,
		}
	}
	return null
}

function BlockedOn({
	step,
	target,
	workspaceId,
}: {
	step: NextStep
	target: NonNullable<ReturnType<typeof useBlockedTarget>>
	workspaceId: string
}) {
	const reason = step.blocked_reason
	// Nothing to add: the action already says what it waits on and there is no reason.
	if (!reason && (target.repeated || !target.known)) return null

	let waitingOn: ReactNode = null
	if (!target.repeated) {
		waitingOn = target.objectId ? (
			<Link
				to="/$workspaceId/objects/$objectId"
				params={{ workspaceId, objectId: target.objectId }}
				className="font-medium text-foreground hover:text-brand"
			>
				{target.label}
			</Link>
		) : (
			<span className="font-medium text-foreground">{target.label}</span>
		)
	}

	return (
		<p className="mt-1.5 text-[11.5px] leading-[1.45] text-muted-foreground">
			{waitingOn && <>Waiting on {waitingOn}</>}
			{waitingOn && reason ? ': ' : ''}
			{reason}
		</p>
	)
}
