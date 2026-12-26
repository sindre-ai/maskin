import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useDailyBudget, useSetDailyBudget } from '@/hooks/use-billing'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import {
	DAILY_BUDGET_MAX_PERCENT,
	DAILY_BUDGET_STOP_SHARES,
	DEFAULT_DAILY_BUDGET_PERCENT,
	DEFAULT_DAILY_BUDGET_STOP_SHARE,
	type DailyBudget,
	type DailyBudgetResponse,
	dailyBudgetSchema,
} from '@maskin/shared'
import { Check } from 'lucide-react'
import type * as React from 'react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

type StopShare = (typeof DAILY_BUDGET_STOP_SHARES)[number]

interface Draft {
	enabled: boolean
	amount: string
	stopShare: StopShare
}

function draftFrom(saved: DailyBudget | null): Draft {
	return {
		enabled: saved !== null,
		amount: saved ? String(saved.amount) : '',
		stopShare: saved?.stop_share ?? DEFAULT_DAILY_BUDGET_STOP_SHARE,
	}
}

function sameDraft(a: Draft, b: Draft): boolean {
	return (
		a.enabled === b.enabled &&
		(!a.enabled || (a.amount.trim() === b.amount.trim() && a.stopShare === b.stopShare))
	)
}

function browserTimezone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
	} catch {
		return 'UTC'
	}
}

/** Returns the message to show under the amount field, or null when the draft is valid. */
export function amountError(amount: string): string | null {
	const n = Number(amount.trim())
	if (amount.trim() === '' || !Number.isFinite(n) || n <= 0) {
		return i18n.t('area:billing.daily.errorAboveZero')
	}
	if (n > DAILY_BUDGET_MAX_PERCENT) {
		return i18n.t('area:billing.daily.errorMax', { max: DAILY_BUDGET_MAX_PERCENT })
	}
	if (Math.abs(n * 10 - Math.round(n * 10)) > 1e-6) return i18n.t('area:billing.daily.errorDecimal')
	return null
}

/** What became of a target saved before percent, in plain words. Null when there was none. */
function earlierTargetNote(
	earlier: DailyBudgetResponse['earlier_target'],
	percent: number,
): string | null {
	if (!earlier) return null
	return earlier.converted
		? i18n.t('area:billing.daily.earlierConverted')
		: i18n.t('area:billing.daily.earlierSuggested', { percent })
}

function PillGroup<T extends string | number>({
	label,
	value,
	options,
	onChange,
	disabled,
}: {
	label: string
	value: T
	options: { value: T; label: string; disabled?: boolean }[]
	onChange: (value: T) => void
	disabled?: boolean
}) {
	const groupId = useId()
	const enabledOptions = options.filter((option) => !option.disabled)
	// One Tab stop: the selected pill, or the first enabled one when none is.
	const stopValue = enabledOptions.some((option) => option.value === value)
		? value
		: enabledOptions[0]?.value

	const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, current: T) => {
		const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown'
		if (!forward && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp') return
		e.preventDefault()
		const idx = enabledOptions.findIndex((option) => option.value === current)
		const step = forward ? 1 : -1
		const next = enabledOptions[(idx + step + enabledOptions.length) % enabledOptions.length]
		if (!next) return
		onChange(next.value)
		document.getElementById(`${groupId}-${next.value}`)?.focus()
	}

	return (
		<div
			role="radiogroup"
			aria-label={label}
			className="flex w-full gap-1 rounded-xl border border-border bg-background p-1 sm:inline-flex sm:w-auto"
		>
			{options.map((option) => {
				const active = value === option.value
				return (
					<button
						key={option.value}
						id={`${groupId}-${option.value}`}
						type="button"
						// biome-ignore lint/a11y/useSemanticElements: custom pill styling; ARIA radio semantics preserved
						role="radio"
						aria-checked={active}
						tabIndex={option.value === stopValue ? 0 : -1}
						disabled={disabled || option.disabled}
						onClick={() => onChange(option.value)}
						onKeyDown={(e) => onKeyDown(e, option.value)}
						className={cn(
							'flex flex-1 items-center justify-center rounded-lg px-4 py-1.5 text-[12.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none',
							active
								? 'bg-primary text-primary-foreground'
								: 'text-muted-foreground hover:text-foreground',
						)}
					>
						{option.label}
					</button>
				)
			})}
		</div>
	)
}

/**
 * Settings, Billing: the one daily target for the workspace (slice 1a of the
 * daily budget bet), set as a percent of the plan. It only reports for now: the
 * stop-at share is stored and nothing is held or stopped. Mounted by the
 * Billing route.
 */
export function DailyBudgetSection({
	workspaceId,
	canEdit,
}: {
	workspaceId: string
	canEdit: boolean
}) {
	const { t } = useTranslation('area')
	const query = useDailyBudget(workspaceId)
	const save = useSetDailyBudget(workspaceId)
	// null = follow the saved value; set once the owner touches a field.
	const [edited, setEdited] = useState<Draft | null>(null)
	const [justSaved, setJustSaved] = useState(false)
	// The amount error waits until the owner has typed or left the field.
	const [amountTouched, setAmountTouched] = useState(false)

	if (query.isLoading) {
		return (
			<div data-testid="daily-budget-loading" aria-busy="true" className="space-y-2">
				<Label className="text-[13px] font-semibold text-muted-foreground">
					{t('billing.daily.title')}
				</Label>
				<Skeleton className="h-16 w-full rounded-xl" />
			</div>
		)
	}

	if (query.isError || !query.data) {
		return (
			<div>
				<Label className="mb-1 text-[13px] font-semibold text-muted-foreground">
					{t('billing.daily.title')}
				</Label>
				<p className="text-xs text-error">{query.error?.message ?? t('billing.daily.loadError')}</p>
			</div>
		)
	}

	const { daily_budget: saved, earlier_target: earlier, plan_limit_known: limitKnown } = query.data
	const savedDraft = draftFrom(saved)
	const draft = edited ?? savedDraft
	// A target made from an earlier token or dollar one is not saved yet, so Save stays on offer.
	const dirty = !sameDraft(draft, savedDraft) || (earlier !== null && edited === null)
	const earlierNote =
		earlier && edited === null
			? earlierTargetNote(earlier, saved?.amount ?? DEFAULT_DAILY_BUDGET_PERCENT)
			: null
	const error = draft.enabled ? amountError(draft.amount) : null
	const showError = error !== null && amountTouched
	const timezone = saved?.timezone ?? browserTimezone()
	const disabled = !canEdit || save.isPending

	const update = (patch: Partial<Draft>) => {
		setJustSaved(false)
		setEdited({ ...draft, ...patch })
	}

	const handleSave = () => {
		if (draft.enabled && error) return
		let next: DailyBudget | null = null
		if (draft.enabled) {
			const parsed = dailyBudgetSchema.safeParse({
				unit: 'percent',
				amount: Number(draft.amount.trim()),
				stop_share: draft.stopShare,
				timezone,
			})
			if (!parsed.success) return
			next = parsed.data
		}
		save.mutate(next, {
			onSuccess: () => {
				setEdited(null)
				setJustSaved(true)
				toast.success(t('billing.daily.saved'))
			},
		})
	}

	return (
		<div data-testid="daily-budget">
			<Label className="mb-1 text-[13px] font-semibold text-muted-foreground">
				{t('billing.daily.title')}
			</Label>
			<p className="mb-3 text-xs text-muted-foreground">{t('billing.daily.intro')}</p>

			<div className="space-y-4 rounded-xl border border-border bg-card p-3">
				<div className="flex items-start justify-between gap-4">
					<div className="min-w-0">
						<span className="block text-[15px] font-medium leading-tight">
							{t('billing.daily.setTarget')}
						</span>
						<span className="text-xs text-muted-foreground">{t('billing.daily.reportsOnly')}</span>
					</div>
					<Switch
						checked={draft.enabled}
						disabled={disabled}
						onCheckedChange={(enabled) => update({ enabled })}
						aria-label={t('billing.daily.setTarget')}
					/>
				</div>

				{draft.enabled && (
					<>
						<div className="space-y-1.5">
							<Label htmlFor="daily-budget-amount">{t('billing.daily.perDay')}</Label>
							<div className="flex items-center gap-2">
								<Input
									id="daily-budget-amount"
									inputMode="decimal"
									autoComplete="off"
									className={cn('sm:max-w-[200px]', showError && 'border-error')}
									value={draft.amount}
									disabled={disabled}
									aria-invalid={showError}
									aria-describedby={showError ? 'daily-budget-amount-error' : undefined}
									onBlur={() => setAmountTouched(true)}
									onChange={(e) => {
										setAmountTouched(true)
										update({ amount: e.target.value })
									}}
									onKeyDown={(e) => {
										if (e.key === 'Enter' && dirty && !error) handleSave()
									}}
								/>
								<span className="text-sm text-muted-foreground">
									{t('billing.daily.percentOfPlan')}
								</span>
							</div>
							<p className="text-xs text-muted-foreground">{t('billing.daily.amountHint')}</p>
							{showError && (
								<p id="daily-budget-amount-error" className="text-xs text-error">
									{error}
								</p>
							)}
						</div>

						<div className="space-y-1.5">
							<Label>{t('billing.daily.stopAt')}</Label>
							<PillGroup
								label={t('billing.daily.stopAt')}
								value={draft.stopShare}
								disabled={disabled}
								options={DAILY_BUDGET_STOP_SHARES.map((share) => ({
									value: share,
									label: `${share}%`,
								}))}
								onChange={(stopShare) => update({ stopShare })}
							/>
							<p className="text-xs text-muted-foreground">{t('billing.daily.stopHint')}</p>
						</div>

						<p className="text-xs text-muted-foreground">
							{error === null
								? t('billing.daily.summaryWithTarget', {
										amount: Number(draft.amount),
										stop: draft.stopShare,
										timezone,
									})
								: t('billing.daily.dayRuns', { timezone })}
						</p>
					</>
				)}

				{earlierNote && <p className="text-xs text-muted-foreground">{earlierNote}</p>}

				{!limitKnown && (
					<p className="text-xs text-muted-foreground">{t('billing.daily.noLimit')}</p>
				)}

				{!canEdit && (
					<p className="text-xs text-muted-foreground">{t('billing.daily.ownersOnly')}</p>
				)}

				{save.isError && (
					<p role="alert" className="text-xs text-error">
						{t('billing.daily.saveFailed')}
					</p>
				)}

				{canEdit && (dirty || justSaved) && (
					<div className="flex items-center gap-2">
						{dirty ? (
							<>
								<Button
									size="sm"
									onClick={handleSave}
									disabled={save.isPending || (draft.enabled && error !== null)}
								>
									{save.isPending ? t('billing.daily.saving') : t('shared:action.save')}
								</Button>
								<Button
									size="sm"
									variant="outline"
									disabled={save.isPending}
									onClick={() => {
										setEdited(null)
										setAmountTouched(false)
										save.reset()
									}}
								>
									{t('shared:action.cancel')}
								</Button>
							</>
						) : (
							// biome-ignore lint/a11y/useSemanticElements: inline span keeps the layout; role=status carries the live-region semantics
							<span className="inline-flex items-center gap-1 text-xs text-success" role="status">
								<Check size={14} /> {t('billing.daily.savedLabel')}
							</span>
						)}
					</div>
				)}
			</div>
		</div>
	)
}
