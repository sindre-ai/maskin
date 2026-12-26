import { getActorInitials } from '@/components/shared/actor-avatar'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { Check, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** The wording key of each scope the Drive connect asks for, so the label and the description follow the language. */
const SCOPE_KEYS: Record<string, string> = {
	'https://www.googleapis.com/auth/drive': 'tools.drive.scope.drive',
}

/** What a Drive scope is called, in the reader's language. A scope without wording keeps the label it came with. */
export function driveScopeLabel(scope: string, fallback: string): string {
	const key = SCOPE_KEYS[scope]
	return key ? i18n.t(`area:${key}.label`) : fallback
}

/** What a Drive scope powers, as the tail of a sentence. Empty for a scope without wording. */
export function driveScopeDescription(scope: string): string {
	const key = SCOPE_KEYS[scope]
	return key ? i18n.t(`area:${key}.description`) : ''
}

export type ScopeState = 'granted' | 'missing'

/** One scope on one human: a tick when the token response carried it, a plus
 *  when it did not. The row announces as "<label>, granted|not granted". */
export function ScopeChip({
	label,
	sublabel,
	state,
}: {
	label: string
	sublabel: string
	state: ScopeState
}) {
	const { t } = useTranslation('area')
	const granted = state === 'granted'
	return (
		<li
			className={cn(
				'flex items-start gap-2 rounded-md border p-2',
				granted ? 'border-success/30 bg-success/5' : 'border-warning/30 bg-warning/5 text-warning',
			)}
			aria-label={t(granted ? 'tools.drive.scope_granted_aria' : 'tools.drive.scope_missing_aria', {
				label,
			})}
			data-state={granted ? 'granted' : 'is-missing'}
		>
			<div
				className={cn(
					'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full',
					granted ? 'bg-success text-white' : 'bg-warning/20',
				)}
				aria-hidden="true"
			>
				{granted ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
			</div>
			<div className="min-w-0">
				<p className={cn('text-xs font-medium', granted ? 'text-foreground' : 'text-warning')}>
					{label}
				</p>
				<p className="font-mono text-[10px] text-muted-foreground">
					{granted ? sublabel : t('tools.drive.not_granted')}
				</p>
			</div>
		</li>
	)
}

/** A human with their Google identity and per-scope status. The scope chips are
 *  children so a provider can pass one chip per scope it asks for. */
export function ScopeRow({
	id,
	name,
	email,
	needsAttention,
	statusLine,
	actionLabel,
	onAction,
	actionPending,
	disconnectLabel,
	onDisconnect,
	children,
}: {
	id: string
	name: string
	email: string
	needsAttention: boolean
	/** Muted line under the identity, e.g. "No Drive reads yet". */
	statusLine?: string
	actionLabel?: string
	onAction?: () => void
	actionPending?: boolean
	/** Secondary action that opens the disconnect flow for this human. */
	disconnectLabel?: string
	onDisconnect?: () => void
	children: React.ReactNode
}) {
	const canWrite = useCanWrite()
	return (
		<li
			className={cn(
				'rounded-md border p-3',
				needsAttention ? 'border-warning/40 bg-warning/5' : 'border-border bg-bg-surface',
			)}
			data-testid={`scope-row-${id}`}
			data-state={needsAttention ? 'is-missing' : 'is-complete'}
		>
			<div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
				<div className="flex min-w-0 items-center gap-3">
					<div
						className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground"
						aria-hidden="true"
					>
						{getActorInitials(name)}
					</div>
					<div className="min-w-0">
						<p className="truncate text-sm font-medium text-foreground">{name}</p>
						<p className="truncate text-xs text-muted-foreground">{email}</p>
						{statusLine && <p className="text-xs text-muted-foreground">{statusLine}</p>}
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap gap-2">
					{actionLabel && onAction && (
						<ViewerTooltip>
							<Button
								size="sm"
								variant="outline"
								onClick={onAction}
								disabled={actionPending || !canWrite}
							>
								{actionLabel}
							</Button>
						</ViewerTooltip>
					)}
					{disconnectLabel && onDisconnect && (
						<ViewerTooltip>
							<Button size="sm" variant="ghost" onClick={onDisconnect} disabled={!canWrite}>
								{disconnectLabel}
							</Button>
						</ViewerTooltip>
					)}
				</div>
			</div>
			<ul className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
				{children}
			</ul>
		</li>
	)
}
