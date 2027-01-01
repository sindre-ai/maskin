import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { usePendingChange, useResolvePendingChange } from '@/hooks/use-pending-item-changes'
import { ApiError, type PendingItemChange, type PendingItemKind } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { diffLines } from '@/lib/line-diff'
import { useWorkspace } from '@/lib/workspace-context'
import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

function fieldLabel(field: string): string {
	// A field of an item's metadata arrives as metadata.<name>.
	const name = field.startsWith('metadata.') ? field.slice('metadata.'.length) : field
	const key = `leftovers:mergechat.change.field.${name}`
	return i18n.exists(key) ? i18n.t(key) : name.replace(/_/g, ' ')
}

/** A stored value as text: a string as it is, anything else as indented JSON, empty as a dash. */
function showValue(value: unknown): string {
	if (value === null || value === undefined || value === '')
		return i18n.t('leftovers:mergechat.change.nothingSet')
	if (typeof value === 'string') return value
	return JSON.stringify(value, null, 2)
}

function ValueBox({ label, value, tone }: { label: string; value: unknown; tone: 'old' | 'new' }) {
	return (
		<div className="min-w-0 flex-1">
			<div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">
				{label}
			</div>
			<pre
				className={
					tone === 'old'
						? 'max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-muted/50 p-2 text-[12.5px] text-muted-foreground'
						: 'max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-brand/30 bg-brand-subtle p-2 text-[12.5px] text-foreground'
				}
			>
				{showValue(value)}
			</pre>
		</div>
	)
}

function describeWhen(iso: string): string {
	const at = new Date(iso)
	return Number.isNaN(at.getTime())
		? ''
		: at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * What an agent asked for on a locked agent, trigger, skill, item or flow, old value and new value per field, with
 * Approve and Reject. Approving applies it once, as the person. Nothing is drawn while the
 * `item-lock` flag is off, or while the item is unlocked with nothing waiting; a locked item with
 * nothing waiting says so, so the empty state is known to be empty and not broken.
 */
export function PendingChangeCard({
	kind,
	id,
	locked,
}: {
	kind: PendingItemKind
	id: string
	locked: boolean
}) {
	const { t } = useTranslation('leftovers')
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: change, isError } = usePendingChange(workspaceId, kind, id)
	const resolve = useResolvePendingChange(workspaceId, kind)

	if (isError) return null
	if (!change) {
		if (!locked) return null
		return (
			<p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
				<Lock size={12} aria-hidden />
				{t('mergechat.change.locked')}
			</p>
		)
	}

	const act = (decision: 'approve' | 'reject') =>
		resolve.mutate(
			{ id: change.id, decision },
			{
				onSuccess: () =>
					toast.success(
						decision === 'approve' ? t('mergechat.change.applied') : t('mergechat.change.rejected'),
					),
				onError: (err) =>
					toast.error(
						err instanceof ApiError
							? err.message
							: decision === 'approve'
								? t('mergechat.change.approveFailed')
								: t('mergechat.change.rejectFailed'),
					),
			},
		)

	return (
		<section
			aria-label={t('mergechat.change.ariaSection')}
			className="flex flex-col gap-3 rounded-lg border border-brand/40 bg-card p-4"
		>
			<header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
				<div className="flex flex-col gap-0.5">
					<h2 className="text-[15px] font-semibold text-foreground">
						{t('mergechat.change.heading')}
					</h2>
					<p className="text-[13px] text-muted-foreground">
						{change.proposed_at
							? t('mergechat.change.askedForOn', {
									who: change.proposed_by_name ?? t('mergechat.change.anAgent'),
									when: describeWhen(change.proposed_at),
								})
							: t('mergechat.change.askedFor', {
									who: change.proposed_by_name ?? t('mergechat.change.anAgent'),
								})}
					</p>
				</div>
				<div className="flex items-center gap-2">
					<ViewerTooltip>
						<Button
							size="sm"
							variant="outline"
							disabled={!canWrite || resolve.isPending}
							onClick={() => act('reject')}
						>
							{t('mergechat.change.reject')}
						</Button>
					</ViewerTooltip>
					<ViewerTooltip>
						<Button
							size="sm"
							disabled={!canWrite || resolve.isPending}
							onClick={() => act('approve')}
						>
							{t('mergechat.change.approve')}
						</Button>
					</ViewerTooltip>
				</div>
			</header>
			<PendingChangeFields change={change} />
		</section>
	)
}

/** A long text as a line difference: removed lines, added lines, unchanged runs folded. */
function TextDiff({ before, after }: { before: string; after: string }) {
	const { t } = useTranslation('leftovers')
	const lines = diffLines(before, after)
	return (
		<pre className="max-h-96 overflow-auto rounded-md border border-border-subtle bg-muted/30 py-1 text-[12.5px]">
			{lines.map((line, idx) => {
				// A line has no id of its own: the position in this fixed list is its identity.
				const key = `${idx}`
				if (line.kind === 'fold') {
					return (
						<div key={key} className="px-2 py-0.5 text-center text-muted-foreground">
							{t('mergechat.change.unchanged', { count: line.count })}
						</div>
					)
				}
				return (
					<div
						key={key}
						className={cn(
							'whitespace-pre-wrap break-words px-2',
							line.kind === 'add' && 'bg-success/15 text-foreground',
							line.kind === 'remove' && 'bg-error/15 text-foreground line-through',
							line.kind === 'same' && 'text-muted-foreground',
						)}
					>
						<span aria-hidden className="select-none pr-2">
							{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
						</span>
						<span className="sr-only">
							{line.kind === 'add'
								? t('mergechat.change.added')
								: line.kind === 'remove'
									? t('mergechat.change.removed')
									: ''}
						</span>
						{line.text}
					</div>
				)
			})}
		</pre>
	)
}

function PendingChangeFields({ change }: { change: PendingItemChange }) {
	const { t } = useTranslation('leftovers')
	const isReset = change.operation === 'reset'
	return (
		<div className="flex flex-col gap-3">
			{isReset && <p className="text-[13px] text-foreground">{t('mergechat.change.resetIntro')}</p>}
			{change.changes.map((c) => (
				<div key={c.field} className="flex flex-col gap-1.5">
					<div className="text-[13px] font-semibold text-foreground">{fieldLabel(c.field)}</div>
					{change.entity_type === 'skill' &&
					c.field === 'content' &&
					typeof c.old === 'string' &&
					typeof c.new === 'string' ? (
						<TextDiff before={c.old} after={c.new} />
					) : (
						<div className="flex flex-col gap-2 sm:flex-row">
							<ValueBox label={t('mergechat.change.now')} value={c.old} tone="old" />
							{!isReset && (
								<ValueBox label={t('mergechat.change.askedForLabel')} value={c.new} tone="new" />
							)}
						</div>
					)}
				</div>
			))}
		</div>
	)
}
