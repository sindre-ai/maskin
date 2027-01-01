import type { BetStatusState } from '@/lib/bet-status'
import { cn } from '@/lib/cn'
import {
	WORK_STATE_CHIP_LABEL,
	WORK_STATE_ORDER,
	type WorkStateCounts,
} from '@/lib/work-state-filter'
import { useTranslation } from 'react-i18next'

export type WorkStateScope = 'all' | 'bet' | 'task'

const SCOPES: Array<{ value: WorkStateScope; labelKey: string }> = [
	{ value: 'all', labelKey: 'workStateFilter.all' },
	{ value: 'bet', labelKey: 'workStateFilter.bets' },
	{ value: 'task', labelKey: 'workStateFilter.tasks' },
]

function Chip({
	pressed,
	onClick,
	children,
}: {
	pressed: boolean
	onClick: () => void
	children: React.ReactNode
}) {
	return (
		<button
			type="button"
			aria-pressed={pressed}
			onClick={onClick}
			className={cn(
				'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
				'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
				pressed
					? 'bg-brand-subtle text-foreground'
					: 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
			)}
		>
			{children}
		</button>
	)
}

/**
 * Work-state filter row for the Objects list (work-state-roll-up flag). Any state clears the filter;
 * the five state chips carry a count of the rows loaded in this list, and a pressed chip shows exactly
 * that many. Counts stay out until every row has a state to count (counts undefined).
 */
export function WorkStateFilterRow({
	scope,
	onScopeChange,
	state,
	onStateChange,
	counts,
}: {
	scope: WorkStateScope | undefined
	onScopeChange: (scope: WorkStateScope) => void
	state: BetStatusState | undefined
	onStateChange: (state: BetStatusState | undefined) => void
	counts: WorkStateCounts | undefined
}) {
	const { t } = useTranslation('objects')
	return (
		<div className="mb-2 flex flex-none flex-wrap items-center gap-x-4 gap-y-1.5">
			<fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0">
				<legend className="sr-only">{t('workStateFilter.itemType')}</legend>
				{SCOPES.map((scopeOption) => (
					<Chip
						key={scopeOption.value}
						pressed={scope === scopeOption.value}
						onClick={() => onScopeChange(scopeOption.value)}
					>
						{t(scopeOption.labelKey)}
					</Chip>
				))}
			</fieldset>
			<fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0">
				<legend className="sr-only">{t('workStateFilter.workState')}</legend>
				<Chip pressed={state === undefined} onClick={() => onStateChange(undefined)}>
					{t('workStateFilter.anyState')}
				</Chip>
				{WORK_STATE_ORDER.map((s) => (
					<Chip
						key={s}
						pressed={state === s}
						onClick={() => onStateChange(state === s ? undefined : s)}
					>
						{WORK_STATE_CHIP_LABEL[s]}
						{counts && <span className="tabular-nums text-muted-foreground">{counts[s]}</span>}
					</Chip>
				))}
				{counts && (
					<span className="ml-1 text-xs text-muted-foreground">
						{t('workStateFilter.inThisList')}
					</span>
				)}
			</fieldset>
		</div>
	)
}
