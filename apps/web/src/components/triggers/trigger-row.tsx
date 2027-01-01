import { ActorAvatar } from '@/components/shared/actor-avatar'
import { PendingChangeBadge } from '@/components/shared/pending-change-count'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { readEventStatusTransition } from '@/components/triggers/trigger-form'
import { Switch } from '@/components/ui/switch'
import { useCanWrite } from '@/hooks/use-can-write'
import type { TriggerResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { describeCopenhagenDateTime, describeCronExpression } from '@/lib/cron'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { Bell, ChevronRight, Clock, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// Entity types and actions the app can name in words. Anything else is shown as the raw id.
const DESCRIBED_ENTITIES = new Set(['object', 'task', 'bet', 'insight'])
const DESCRIBED_ACTIONS = new Set(['created', 'updated', 'deleted', 'commented', 'modified'])

export function describeTrigger(trigger: Pick<TriggerResponse, 'type' | 'config'>): string {
	const config = trigger.config ?? {}
	if (trigger.type === 'event') {
		const rawEntity = String(config.entity_type ?? 'object')
		const rawAction = String(config.action ?? 'modified')
		const entity = DESCRIBED_ENTITIES.has(rawEntity)
			? i18n.t(`agents:trigger.describe.entity.${rawEntity}`)
			: rawEntity
		if (rawAction === 'status_changed') {
			const { fromStatus, toStatus } = readEventStatusTransition(config)
			const from = fromStatus === '__any__' ? i18n.t('agents:trigger.describe.any') : fromStatus
			const to = toStatus === '__any__' ? i18n.t('agents:trigger.describe.any') : toStatus
			return i18n.t('agents:trigger.describe.statusChanged', { entity, from, to })
		}
		const action = DESCRIBED_ACTIONS.has(rawAction)
			? i18n.t(`agents:trigger.describe.action.${rawAction}`)
			: rawAction
		return i18n.t('agents:trigger.describe.eventAction', { entity, action })
	}
	if (trigger.type === 'cron') {
		const expr = config.expression ? String(config.expression) : ''
		if (!expr) return i18n.t('agents:trigger.describe.schedule')
		// describeCronExpression hands the raw text back for a schedule it cannot put into words.
		const described = describeCronExpression(expr)
		return described === expr
			? i18n.t('agents:trigger.describe.schedule')
			: i18n.t('agents:trigger.describe.runs', { schedule: described })
	}
	if (trigger.type === 'reminder') {
		const at = config.scheduled_at ? new Date(String(config.scheduled_at)) : null
		if (at && !Number.isNaN(at.getTime())) {
			return i18n.t('agents:trigger.describe.firesOn', { when: describeCopenhagenDateTime(at) })
		}
		return i18n.t('agents:trigger.describe.reminder')
	}
	return trigger.type
}

export const TRIGGER_TYPE_ICON: Record<string, typeof Zap> = {
	event: Zap,
	cron: Clock,
	reminder: Bell,
}

// The 34px glyph tile (mockup 1547) — one tint per trigger kind, always a
// semantic pair so both modes stay legible.
const TRIGGER_TYPE_TILE: Record<string, string> = {
	event: 'bg-brand-subtle text-brand-subtle-foreground',
	cron: 'bg-secondary text-secondary-foreground',
	reminder: 'bg-muted text-muted-foreground',
}

export function TriggerRow({
	trigger,
	workspaceId,
	agentName,
	agentId,
	agentType = 'agent',
	onToggleEnabled,
	isToggling,
	v4Polish = false,
}: {
	trigger: TriggerResponse
	workspaceId: string
	agentName: string
	agentId?: string
	agentType?: string
	/** Wire to flip the trigger on/off inline. Omitted (e.g. read-only surfaces)
	 *  hides the switch rather than rendering a dead control. */
	onToggleEnabled?: (next: boolean) => void
	isToggling?: boolean
	/** v4 row parity: state label sized to match the LoopRow state pill and no
	 *  trailing chevron, so the right rail reads as `state label + toggle`.
	 *  The loops page opts in; other surfaces keep the original row. */
	v4Polish?: boolean
}) {
	const { t } = useTranslation('agents')
	const canWrite = useCanWrite()
	const Icon = TRIGGER_TYPE_ICON[trigger.type] ?? Zap
	const description = describeTrigger(trigger)

	return (
		// The row is a link *and* carries an inline switch. Nesting a button in an
		// anchor is invalid and would navigate on toggle, so the link is a full-row
		// overlay underneath pointer-transparent content, and only the switch opts
		// pointer events back in.
		<div className="group relative flex items-center gap-3.5 border-b border-border px-3.5 py-4 transition-colors duration-150 hover:bg-muted">
			<Link
				to="/$workspaceId/triggers/$triggerId"
				params={{ workspaceId, triggerId: trigger.id }}
				className="absolute inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<span className="sr-only">{t('trigger.row.open', { name: trigger.name })}</span>
			</Link>

			<span
				aria-hidden="true"
				className={cn(
					'pointer-events-none relative grid size-[34px] shrink-0 place-items-center rounded-[10px]',
					TRIGGER_TYPE_TILE[trigger.type] ?? TRIGGER_TYPE_TILE.event,
				)}
			>
				<Icon size={16} />
			</span>

			<div className="pointer-events-none relative min-w-0 flex-1 leading-[1.4]">
				<p className="flex items-center gap-2">
					<span className="truncate text-[13px] font-bold text-foreground">{trigger.name}</span>
					<PendingChangeBadge kind="trigger" id={trigger.id} />
				</p>
				<p className="mt-0.5 truncate text-[11.5px] text-muted-foreground">{description}</p>
			</div>

			<div className="pointer-events-none relative hidden shrink-0 items-center gap-1.5 md:flex">
				<ActorAvatar id={agentId} name={agentName} type={agentType} />
				<span className="text-[11.5px] text-muted-foreground">{agentName}</span>
			</div>

			<span
				className={cn(
					'pointer-events-none relative shrink-0 text-right font-semibold',
					v4Polish ? 'text-xs' : 'w-6 text-[11px]',
					trigger.enabled ? 'text-success' : 'text-muted-foreground',
				)}
			>
				{trigger.enabled ? t('trigger.row.on') : t('trigger.row.off')}
			</span>

			{onToggleEnabled && (
				<span className="relative shrink-0">
					<ViewerTooltip>
						<Switch
							checked={trigger.enabled}
							disabled={isToggling || !canWrite}
							onCheckedChange={(next) => onToggleEnabled(next)}
							aria-label={t(trigger.enabled ? 'trigger.row.disable' : 'trigger.row.enable', {
								name: trigger.name,
							})}
						/>
					</ViewerTooltip>
				</span>
			)}

			{!v4Polish && (
				<ChevronRight
					size={15}
					aria-hidden="true"
					className="pointer-events-none relative shrink-0 text-muted-foreground"
				/>
			)}
		</div>
	)
}
