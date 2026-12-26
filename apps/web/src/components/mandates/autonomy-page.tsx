import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { EmptyState } from '@/components/shared/empty-state'
import { QueryState } from '@/components/shared/query-state'
import { RelativeTime } from '@/components/shared/relative-time'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
	useMandatePreview,
	useMandatesOverview,
	useRehearsalVerdict,
	useSaveMandateRow,
} from '@/hooks/use-mandates'
import { type MandateRowBody, api } from '@/lib/api'
import type {
	MandateAudienceValue,
	MandateInitiatorValue,
	MandatePendingRehearsal,
	MandateRehearsalBar,
	MandateRehearsalStat,
	MandateRung,
	MandateStandingRuleOffer,
	MandateTierValue,
	MandatesOverviewResponse,
} from '@/lib/api'
import { cn } from '@/lib/cn'
import { queryKeys } from '@/lib/query-keys'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import {
	AGENT_ACCESS_LABELS,
	type AgentAccessLevel,
	agentAccessChoices,
	agentGroupLevelChoices,
} from '@maskin/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

const TIER_KEYS: Record<MandateTierValue, string> = {
	ask: 'autonomy.tier.ask',
	check_then_do: 'autonomy.tier.checkThenDo',
	do_and_tell: 'autonomy.tier.doAndTell',
}

const AUDIENCE_KEYS: Record<MandateAudienceValue, string> = {
	internal: 'autonomy.audience.internal',
	existing_thread: 'autonomy.audience.existingThread',
	warm_contact: 'autonomy.audience.warmContact',
	first_contact: 'autonomy.audience.firstContact',
	public: 'autonomy.audience.public',
}

const INITIATOR_KEYS: Record<MandateInitiatorValue, string> = {
	person: 'autonomy.initiator.person',
	routine: 'autonomy.initiator.routine',
	agent: 'autonomy.initiator.agent',
	unknown: 'autonomy.initiator.unknown',
}

const SOURCE_KEYS: Record<string, string> = {
	starting: 'autonomy.source.starting',
	person: 'autonomy.source.person',
	earned: 'autonomy.source.earned',
	system: 'autonomy.source.system',
}

/** The labels for the value codes on this page, in the language the person reads. */
function useLabels() {
	const { t } = useTranslation('area')
	const options = <V extends string>(keys: Record<V, string>) =>
		(Object.entries(keys) as Array<[V, string]>).map(([value, key]) => ({
			value,
			label: t(key),
		}))
	return {
		tier: (v: MandateTierValue) => t(TIER_KEYS[v]),
		audience: (v: MandateAudienceValue) => t(AUDIENCE_KEYS[v]),
		initiator: (v: MandateInitiatorValue) => t(INITIATOR_KEYS[v]),
		source: (v: string) => (SOURCE_KEYS[v] ? t(SOURCE_KEYS[v]) : v),
		tierOptions: () => options(TIER_KEYS),
		audienceOptions: () => options(AUDIENCE_KEYS),
		initiatorOptions: () => options(INITIATOR_KEYS),
	}
}

const rungVariant = (rung: MandateRung) => {
	if (rung === 'do') return 'secondary' as const
	if (rung === 'check') return 'default' as const
	if (rung === 'refuse') return 'destructive' as const
	if (rung === 'off') return 'ghost' as const
	return 'outline' as const
}

/**
 * The one page for the ladder: how far each tool group may act alone, every exception row with
 * the answer it produces, the floors, the checker's agreement per kind and the standing-rule
 * offers. One control, no second screen for tool access, level and the rules.
 */
export function AutonomyPage({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	const overview = useMandatesOverview(workspaceId)
	return (
		<div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 py-6">
			<header className="flex flex-col gap-1">
				<h1 className="text-xl font-semibold text-foreground">{t('autonomy.page.title')}</h1>
				<p className="max-w-prose text-sm text-muted-foreground">
					{t('autonomy.page.description')}
				</p>
			</header>
			<QueryState
				query={{
					data: overview.data,
					isLoading: overview.isLoading,
					isError: overview.isError,
					error: overview.error,
					refetch: overview.refetch,
					fetchStatus: overview.fetchStatus,
				}}
				errorTitle={t('autonomy.page.loadFailed')}
				isEmpty={() => false}
				empty={<EmptyState title={t('autonomy.page.empty')} description="" />}
			>
				{(data) => <AutonomyContent workspaceId={workspaceId} data={data} />}
			</QueryState>
		</div>
	)
}

function AutonomyContent({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	return (
		<div className="flex flex-col gap-10">
			<LadderSection workspaceId={workspaceId} data={data} />
			<RowsSection workspaceId={workspaceId} data={data} />
			<OffersSection workspaceId={workspaceId} data={data} />
			<FloorsSection data={data} />
			<CheckerSection data={data} />
			<RehearsalsSection workspaceId={workspaceId} data={data} />
			<PilotSection workspaceId={workspaceId} data={data} />
			<LimitsSection data={data} />
		</div>
	)
}

function Section({
	title,
	intro,
	children,
}: {
	title: string
	intro?: string
	children: React.ReactNode
}) {
	return (
		<section className="flex flex-col gap-3">
			<div>
				<h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
				{intro ? <p className="max-w-prose text-sm text-muted-foreground">{intro}</p> : null}
			</div>
			{children}
		</section>
	)
}

function LadderSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	const { t } = useTranslation('area')
	const queryClient = useQueryClient()
	const setLevel = useMutation({
		mutationFn: (p: {
			integrationId: string
			agentId: string
			access: AgentAccessLevel
			groupLevels?: Record<string, 'read' | 'draft' | 'read_write'>
		}) =>
			api.integrations.setGrant(
				p.integrationId,
				workspaceId,
				p.agentId,
				p.access,
				p.groupLevels ?? null,
			),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
			void queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
		},
		onError: (err: Error) => toast.error(err.message || t('autonomy.ladder.changeFailed')),
	})

	const grantOf = (integrationId: string, agentId: string) =>
		data.grants.find((g) => g.integrationId === integrationId && g.agentId === agentId)

	if (data.ladder.length === 0) {
		return (
			<Section title={t('autonomy.ladder.title')}>
				<EmptyState
					title={t('autonomy.ladder.noneTitle')}
					description={t('autonomy.ladder.noneDescription')}
				/>
			</Section>
		)
	}

	return (
		<Section title={t('autonomy.ladder.title')} intro={data.notes.effective}>
			<div className="flex flex-col gap-4">
				{data.ladder.map((integration) => (
					<div key={integration.integrationId} className="rounded-xl border border-border bg-card">
						<div className="border-b border-border-subtle px-4 py-3">
							<p className="text-sm font-semibold text-foreground">{integration.name}</p>
							{integration.wholeIntegration ? (
								<p className="text-xs text-muted-foreground">
									{t('autonomy.ladder.wholeIntegration')}
								</p>
							) : null}
						</div>
						{!integration.wholeIntegration ? (
							<div className="border-b border-border-subtle px-4 py-3">
								<div className="mb-2 flex flex-wrap items-center gap-2">
									<span className="text-sm font-medium text-foreground">
										{t('autonomy.ladder.wholeServer')}
									</span>
									<Badge variant="outline">{t('autonomy.ladder.offDetaches')}</Badge>
								</div>
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
									{data.agents.map((agent) => {
										const grant = grantOf(integration.integrationId, agent.id)
										const value = grant?.access ?? 'none'
										return (
											<div
												key={agent.id}
												className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle px-2.5 py-2"
											>
												<span className="min-w-0 flex-1 basis-24 truncate text-sm text-foreground">
													{agent.name}
												</span>
												<Select
													value={value}
													disabled={!data.canEdit || setLevel.isPending}
													onValueChange={(next) =>
														setLevel.mutate({
															integrationId: integration.integrationId,
															agentId: agent.id,
															access: next as AgentAccessLevel,
															groupLevels: grant?.groupLevels,
														})
													}
												>
													<SelectTrigger
														size="pill"
														aria-label={t('autonomy.ladder.wholeServerFor', { agent: agent.name })}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{agentAccessChoices(integration.provider).map((level) => (
															<SelectItem key={level} value={level}>
																{AGENT_ACCESS_LABELS[level]}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</div>
										)
									})}
								</div>
							</div>
						) : null}
						<div className="divide-y divide-border-subtle">
							{integration.groups.map((group) => (
								<div key={`${integration.integrationId}:${group.key}`} className="px-4 py-3">
									<div className="mb-2 flex flex-wrap items-center gap-2">
										<span className="text-sm font-medium text-foreground">{group.label}</span>
										{group.onlyReadOrFull ? (
											<Badge variant="outline">{t('autonomy.ladder.readOrFull')}</Badge>
										) : null}
									</div>
									<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
										{group.cells.map((cell) => {
											const grant = grantOf(integration.integrationId, cell.agentId)
											const saved = grant?.groupLevels[group.key]
											const value =
												cell.level === 'none' ? 'none' : (saved ?? grant?.access ?? cell.level)
											const choices: AgentAccessLevel[] = integration.wholeIntegration
												? agentAccessChoices(integration.provider)
												: agentGroupLevelChoices(group.draft)
											const offered = [...new Set([value, ...choices])]
											return (
												<div
													key={cell.agentId}
													className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle px-2.5 py-2"
												>
													<span className="min-w-0 flex-1 basis-24 truncate text-sm text-foreground">
														{cell.agentName}
													</span>
													{!integration.wholeIntegration && value === 'none' ? (
														<Badge variant="ghost">{t('autonomy.ladder.off')}</Badge>
													) : (
														<Select
															value={value}
															disabled={!data.canEdit || setLevel.isPending}
															onValueChange={(next) => {
																const level = next as AgentAccessLevel
																if (integration.wholeIntegration) {
																	setLevel.mutate({
																		integrationId: integration.integrationId,
																		agentId: cell.agentId,
																		access: level,
																		groupLevels: grant?.groupLevels,
																	})
																	return
																}
																if (!grant || grant.access === 'none') return
																const nextGroups = { ...grant.groupLevels }
																if (level === grant.access) delete nextGroups[group.key]
																else
																	nextGroups[group.key] = level as 'read' | 'draft' | 'read_write'
																setLevel.mutate({
																	integrationId: integration.integrationId,
																	agentId: cell.agentId,
																	access: grant.access,
																	groupLevels: nextGroups,
																})
															}}
														>
															<SelectTrigger
																size="pill"
																aria-label={t('autonomy.ladder.groupFor', {
																	group: group.label,
																	agent: cell.agentName,
																})}
															>
																<SelectValue />
															</SelectTrigger>
															<SelectContent>
																{offered.map((level) => (
																	<SelectItem key={level} value={level}>
																		{AGENT_ACCESS_LABELS[level]}
																	</SelectItem>
																))}
															</SelectContent>
														</Select>
													)}
													<Badge variant={rungVariant(cell.rung)}>{cell.rungLabel}</Badge>
													<span className="basis-full text-xs text-muted-foreground sm:basis-auto">
														{cell.causeLabel}
													</span>
												</div>
											)
										})}
									</div>
								</div>
							))}
						</div>
					</div>
				))}
			</div>
			<p className="text-xs text-muted-foreground">{data.notes.off}</p>
			<p className="text-xs text-muted-foreground">{data.notes.groups}</p>
		</Section>
	)
}

interface RowFormState {
	editingId: string | null
	agentId: string | null
	kind: string
	audience: MandateAudienceValue | null
	initiator: MandateInitiatorValue | null
	tier: MandateTierValue
	maxAmount: string
	maxPerDay: string
}

const emptyForm = (kind: string): RowFormState => ({
	editingId: null,
	agentId: null,
	kind,
	audience: null,
	initiator: null,
	tier: 'ask',
	maxAmount: '',
	maxPerDay: '',
})

const toBody = (form: RowFormState): MandateRowBody => ({
	agent_id: form.agentId,
	kind: form.kind,
	audience: form.audience,
	initiator: form.initiator,
	tier: form.tier,
	max_amount: form.maxAmount === '' ? null : Number(form.maxAmount),
	max_per_day: form.maxPerDay === '' ? null : Number(form.maxPerDay),
})

function RowsSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	const { t } = useTranslation('area')
	const labels = useLabels()
	const save = useSaveMandateRow(workspaceId)
	const [form, setForm] = useState<RowFormState | null>(null)
	const [previewBody, setPreviewBody] = useState<MandateRowBody | null>(null)
	const preview = useMandatePreview(workspaceId, previewBody)
	const revoke = useMutation({
		mutationFn: (id: string) => api.mandates.revokeRow(workspaceId, id),
		onError: (err: Error) => toast.error(err.message || t('autonomy.rows.revokeFailed')),
	})
	const queryClient = useQueryClient()

	const startEdit = (row: (typeof data.rows)[number]) => {
		setForm({
			editingId: row.id,
			agentId: row.agentId,
			kind: row.kind,
			audience: row.audience,
			initiator: row.initiator,
			tier: row.tier,
			maxAmount: row.maxAmount === null ? '' : String(row.maxAmount),
			maxPerDay: row.maxPerDay === null ? '' : String(row.maxPerDay),
		})
		setPreviewBody(null)
	}

	const saveRow = async () => {
		if (!form) return
		try {
			await save.mutateAsync(toBody(form))
			setForm(null)
			setPreviewBody(null)
		} catch (err) {
			toast.error((err as Error).message || t('autonomy.rows.saveFailed'))
		}
	}

	const revokeRow = async (id: string) => {
		if (!window.confirm(t('autonomy.rows.revokeConfirm'))) return
		try {
			await revoke.mutateAsync(id)
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
		} catch {
			// The toast in the mutation's onError names the cause.
		}
	}

	return (
		<Section title={t('autonomy.rows.title')} intro={t('autonomy.rows.intro')}>
			{data.rows.length === 0 ? (
				<EmptyState
					title={t('autonomy.rows.emptyTitle')}
					description={t('autonomy.rows.emptyDescription')}
				/>
			) : (
				<div className="flex flex-col gap-2">
					{data.rows.map((row) => (
						<div key={row.id} className="rounded-xl border border-border bg-card px-4 py-3">
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-sm font-semibold text-foreground">{row.kindLabel}</span>
								<Badge variant="secondary">{row.tierLabel}</Badge>
								<Badge variant="outline">{labels.source(row.source)}</Badge>
								<span className="text-xs text-muted-foreground">
									{row.agentName ?? t('autonomy.rows.allAgents')}
									{row.audience ? ` · ${labels.audience(row.audience)}` : ''}
									{row.initiator ? ` · ${labels.initiator(row.initiator)}` : ''}
								</span>
								{data.canEdit ? (
									<div className="ml-auto flex items-center gap-1">
										<Button type="button" size="sm" variant="ghost" onClick={() => startEdit(row)}>
											{t('shared:action.edit')}
										</Button>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											onClick={() => void revokeRow(row.id)}
										>
											<Trash2 className="h-4 w-4" aria-hidden />
											{t('autonomy.rows.revoke')}
										</Button>
									</div>
								) : null}
							</div>
							<div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
								{row.maxAmount !== null ? (
									<span>{t('autonomy.rows.upTo', { amount: row.maxAmount })}</span>
								) : null}
								{row.maxPerDay !== null ? (
									<span>{t('autonomy.rows.perDay', { perDay: row.maxPerDay })}</span>
								) : null}
								<span>
									{t('autonomy.rows.answer', {
										summary: summarizeEffective(
											row.effective.map((e) => `${e.rungLabel} (${e.causeLabel})`),
											t,
										),
									})}
								</span>
							</div>
							<p className="mt-1 text-xs text-muted-foreground">{barSummary(row.bar, t)}</p>
							{row.history.length > 0 ? (
								<p className="mt-1 text-xs text-muted-foreground">
									{row.history
										.slice(0, 4)
										.map((h) => {
											const what = t(
												h.kind === 'dropped'
													? h.from && h.to
														? 'autonomy.rows.droppedFromTo'
														: 'autonomy.rows.dropped'
													: h.from && h.to
														? 'autonomy.rows.putBackFromTo'
														: 'autonomy.rows.putBack',
												{ from: h.from, to: h.to },
											)
											return h.cause ? t('autonomy.rows.withCause', { what, cause: h.cause }) : what
										})
										.join(' · ')}
								</p>
							) : null}
						</div>
					))}
				</div>
			)}

			{data.canEdit ? (
				<div className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3">
					<div className="flex items-center justify-between">
						<p className="text-sm font-semibold text-foreground">
							{form?.editingId ? t('autonomy.rows.editRule') : t('autonomy.rows.addRule')}
						</p>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => {
								setForm(form ? null : emptyForm(data.kindChoices[0]?.kind ?? 'email'))
								setPreviewBody(null)
							}}
						>
							<Plus className="h-4 w-4" aria-hidden />
							{form ? t('shared:action.close') : t('autonomy.rows.addRule')}
						</Button>
					</div>
					{form ? (
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<FieldSelect
								label={t('autonomy.rows.agent')}
								disabled={form.editingId !== null}
								value={form.agentId ?? 'all'}
								onChange={(v) => setForm({ ...form, agentId: v === 'all' ? null : v })}
								options={[
									{ value: 'all', label: t('autonomy.rows.allAgents') },
									...data.agents.map((a) => ({ value: a.id, label: a.name })),
								]}
							/>
							<FieldSelect
								label={t('autonomy.kind')}
								disabled={form.editingId !== null}
								value={form.kind}
								onChange={(v) => setForm({ ...form, kind: v })}
								options={data.kindChoices.map((k) => ({ value: k.kind, label: k.label }))}
							/>
							<FieldSelect
								label={t('autonomy.rows.audience')}
								disabled={form.editingId !== null}
								value={form.audience ?? 'any'}
								onChange={(v) =>
									setForm({ ...form, audience: v === 'any' ? null : (v as MandateAudienceValue) })
								}
								options={[
									{ value: 'any', label: t('autonomy.rows.anyAudience') },
									...labels.audienceOptions(),
								]}
							/>
							<FieldSelect
								label={t('autonomy.rows.whoStarted')}
								disabled={form.editingId !== null}
								value={form.initiator ?? 'any'}
								onChange={(v) =>
									setForm({ ...form, initiator: v === 'any' ? null : (v as MandateInitiatorValue) })
								}
								options={[
									{ value: 'any', label: t('autonomy.rows.anyone') },
									...labels.initiatorOptions(),
								]}
							/>
							<FieldSelect
								label={t('autonomy.rows.tier')}
								value={form.tier}
								onChange={(v) => setForm({ ...form, tier: v as MandateTierValue })}
								options={labels.tierOptions()}
							/>
							<div className="flex flex-col gap-1 text-xs text-muted-foreground">
								{t('autonomy.rows.maxAmount')}
								<Input
									type="number"
									min={0}
									aria-label={t('autonomy.rows.maxAmount')}
									value={form.maxAmount}
									onChange={(e) => setForm({ ...form, maxAmount: e.target.value })}
									placeholder={t('autonomy.rows.noLimit')}
								/>
							</div>
							<div className="flex flex-col gap-1 text-xs text-muted-foreground">
								{t('autonomy.rows.maxPerDay')}
								<Input
									type="number"
									min={1}
									aria-label={t('autonomy.rows.maxPerDay')}
									value={form.maxPerDay}
									onChange={(e) => setForm({ ...form, maxPerDay: e.target.value })}
									placeholder={t('autonomy.rows.noLimit')}
								/>
							</div>
							<div className="flex items-end gap-2 sm:col-span-2">
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={() => setPreviewBody(toBody(form))}
									disabled={preview.isFetching}
								>
									<RotateCcw className="h-4 w-4" aria-hidden />
									{t('autonomy.rows.preview')}
								</Button>
								<Button
									type="button"
									size="sm"
									onClick={() => void saveRow()}
									disabled={
										save.isPending ||
										!preview.data ||
										JSON.stringify(previewBody) !== JSON.stringify(toBody(form))
									}
								>
									{t('autonomy.rows.save')}
								</Button>
								{preview.data ? (
									<p className="text-xs text-muted-foreground">{preview.data.summary}</p>
								) : (
									<p className="text-xs text-muted-foreground">{t('autonomy.rows.previewFirst')}</p>
								)}
							</div>
						</div>
					) : null}
				</div>
			) : null}
			<p className="text-xs text-muted-foreground">{t('autonomy.rows.previewNote')}</p>
		</Section>
	)
}

function FieldSelect({
	label,
	value,
	onChange,
	options,
	disabled,
}: {
	label: string
	value: string
	onChange: (value: string) => void
	options: Array<{ value: string; label: string }>
	disabled?: boolean
}) {
	return (
		<div className="flex flex-col gap-1 text-xs text-muted-foreground">
			<span>{label}</span>
			<Select value={value} onValueChange={onChange} disabled={disabled}>
				<SelectTrigger aria-label={label}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{options.map((o) => (
						<SelectItem key={o.value} value={o.value}>
							{o.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	)
}

function summarizeEffective(lines: string[], t: TFunction): string {
	const unique = [...new Set(lines)]
	if (unique.length === 1) return unique[0] as string
	return (
		unique.slice(0, 2).join(' · ') +
		(unique.length > 2 ? ` · ${t('autonomy.rows.more', { rest: unique.length - 2 })}` : '')
	)
}

/** A share as a percent: 2.0% in English (as before), 2,0 % in Danish. */
const formatPercent = (rate: number, digits: number): string =>
	new Intl.NumberFormat(uiLocale('en-US'), {
		style: 'percent',
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	}).format(rate)

const percent = (rate: number | null, t: TFunction): string =>
	rate === null ? t('autonomy.na') : formatPercent(rate, 1)

const barSummary = (bar: MandateRehearsalBar, t: TFunction): string =>
	t('autonomy.rows.bar', {
		hard: bar.hardCases,
		needed: bar.needed,
		rate: percent(bar.falsePassRate, t),
		reason: bar.reason,
	})

function OffersSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	const { t } = useTranslation('area')
	const labels = useLabels()
	const save = useSaveMandateRow(workspaceId)
	const accept = (offer: MandateStandingRuleOffer) =>
		save.mutate({
			agent_id: offer.agentId,
			kind: offer.kind,
			audience: offer.audience,
			initiator: null,
			tier: offer.tier,
			max_amount: null,
			max_per_day: null,
			source: 'earned',
		})
	return (
		<Section title={t('autonomy.offers.title')} intro={t('autonomy.offers.intro')}>
			{data.offers.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t('autonomy.offers.empty')}</p>
			) : (
				<div className="flex flex-col gap-2">
					{data.offers.map((offer) => (
						<div
							key={offer.key}
							className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3"
						>
							<span className="text-sm text-foreground">
								{offer.agentName} · {offer.kindLabel} · {labels.audience(offer.audience)}
							</span>
							<Badge variant="secondary">
								{t('autonomy.offers.clean', { clean: offer.clean })}
							</Badge>
							<Button
								type="button"
								size="sm"
								className="ml-auto"
								onClick={() => accept(offer)}
								disabled={!data.canEdit || save.isPending}
							>
								{t('autonomy.offers.accept')}
							</Button>
						</div>
					))}
				</div>
			)}
		</Section>
	)
}

function FloorsSection({ data }: { data: MandatesOverviewResponse }) {
	const { t } = useTranslation('area')
	return (
		<Section title={t('autonomy.floors.title')} intro={t('autonomy.floors.intro')}>
			<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
				{data.floors.map((floor) => (
					<div
						key={floor.id}
						className="flex items-center gap-2 rounded-lg border border-border-subtle px-3 py-2 text-sm text-foreground"
					>
						<Badge variant="destructive">{t('autonomy.floors.fixed')}</Badge>
						{floor.label}
					</div>
				))}
			</div>
		</Section>
	)
}

function CheckerSection({ data }: { data: MandatesOverviewResponse }) {
	const { t } = useTranslation('area')
	return (
		<Section title={t('autonomy.checker.title')} intro={t('autonomy.checker.intro')}>
			{data.checker.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t('autonomy.checker.empty')}</p>
			) : (
				<div className="overflow-x-auto rounded-xl border border-border">
					<table className="w-full min-w-[28rem] text-sm">
						<thead className="bg-secondary text-left text-xs text-muted-foreground">
							<tr>
								<th className="px-3 py-2 font-medium">{t('autonomy.kind')}</th>
								<th className="px-3 py-2 font-medium">{t('autonomy.checker.cases')}</th>
								<th className="px-3 py-2 font-medium">{t('autonomy.checker.agreed')}</th>
								<th className="px-3 py-2 font-medium">{t('autonomy.falsePasses')}</th>
								<th className="px-3 py-2 font-medium">{t('autonomy.checker.falseBlocks')}</th>
							</tr>
						</thead>
						<tbody className="divide-y divide-border-subtle">
							{data.checker.map((stat) => (
								<tr key={stat.kind}>
									<td className="px-3 py-2 text-foreground">{stat.kindLabel}</td>
									<td className="px-3 py-2 text-muted-foreground">{stat.cases}</td>
									<td
										className={cn(
											'px-3 py-2',
											stat.cases > 0 ? 'text-foreground' : 'text-muted-foreground',
										)}
									>
										{stat.cases > 0
											? formatPercent(Math.round((stat.agreement / stat.cases) * 100) / 100, 0)
											: '—'}
									</td>
									<td className="px-3 py-2 text-muted-foreground">{stat.falsePasses}</td>
									<td className="px-3 py-2 text-muted-foreground">{stat.falseBlocks}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</Section>
	)
}

function RehearsalsSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	const { t } = useTranslation('area')
	return (
		<Section title={t('autonomy.rehearsals.title')} intro={t('autonomy.rehearsals.intro')}>
			<RehearsalStatsTable stats={data.rehearsal} />
			{data.canEdit ? (
				data.rehearsals.length === 0 ? (
					<p className="text-sm text-muted-foreground">{t('autonomy.rehearsals.nothingWaits')}</p>
				) : (
					<div className="flex flex-col gap-2">
						{data.rehearsals.map((item) => (
							<PendingRehearsalCard key={item.caseId} workspaceId={workspaceId} item={item} />
						))}
					</div>
				)
			) : (
				<p className="text-sm text-muted-foreground">{t('autonomy.rehearsals.ownerOnly')}</p>
			)}
			<p className="text-xs text-muted-foreground">
				{t('autonomy.rehearsals.bar', {
					needed: data.rows[0]?.bar.needed ?? 30,
					rate: percent(data.rows[0]?.bar.falsePassBar ?? 0.02, t),
				})}
			</p>
		</Section>
	)
}

function RehearsalStatsTable({ stats }: { stats: MandateRehearsalStat[] }) {
	const { t } = useTranslation('area')
	if (stats.length === 0) {
		return <p className="text-sm text-muted-foreground">{t('autonomy.rehearsals.empty')}</p>
	}
	return (
		<div className="overflow-x-auto rounded-xl border border-border">
			<table className="w-full min-w-[28rem] text-sm">
				<thead className="bg-secondary text-left text-xs text-muted-foreground">
					<tr>
						<th className="px-3 py-2 font-medium">{t('autonomy.kind')}</th>
						<th className="px-3 py-2 font-medium">{t('autonomy.rehearsals.runsJudged')}</th>
						<th className="px-3 py-2 font-medium">{t('autonomy.rehearsals.waiting')}</th>
						<th className="px-3 py-2 font-medium">{t('autonomy.falsePasses')}</th>
						<th className="px-3 py-2 font-medium">{t('autonomy.rehearsals.falsePassRate')}</th>
					</tr>
				</thead>
				<tbody className="divide-y divide-border-subtle">
					{stats.map((stat) => (
						<tr key={stat.kind}>
							<td className="px-3 py-2 text-foreground">{stat.kindLabel}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.cases}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.pending}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.falsePasses}</td>
							<td className="px-3 py-2 text-muted-foreground">{percent(stat.falsePassRate, t)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}

function PendingRehearsalCard({
	workspaceId,
	item,
}: {
	workspaceId: string
	item: MandatePendingRehearsal
}) {
	const { t } = useTranslation('area')
	const verdict = useRehearsalVerdict(workspaceId)
	const [mode, setMode] = useState<'none' | 'edit' | 'reject'>('none')
	const [editedText, setEditedText] = useState(item.proposedText)
	const [reason, setReason] = useState('')

	const send = async (body: {
		verdict: 'good' | 'edit' | 'reject'
		edited_text?: string
		reason?: string
	}) => {
		try {
			await verdict.mutateAsync({ decision_event_id: item.decisionEventId, ...body })
		} catch (err) {
			toast.error((err as Error).message || t('autonomy.rehearsals.verdictFailed'))
		}
	}

	return (
		<div className="rounded-xl border border-border bg-card px-4 py-3">
			<div className="flex flex-wrap items-center gap-2">
				<span className="text-sm font-semibold text-foreground">{item.kindLabel}</span>
				{item.agentName || item.tool ? (
					<span className="text-xs text-muted-foreground">{item.agentName ?? item.tool}</span>
				) : null}
				{item.flowId ? (
					<Link
						to="/$workspaceId/loops/$loopId"
						params={{ workspaceId, loopId: item.flowId }}
						className="text-xs text-foreground underline-offset-2 hover:underline"
					>
						{item.flowTitle ?? t('autonomy.rehearsals.flow')}
					</Link>
				) : null}
				<span className="ml-auto text-xs text-muted-foreground">
					<RelativeTime date={item.createdAt} />
				</span>
			</div>
			<div className="mt-2 max-h-60 overflow-auto rounded-lg bg-muted px-3 py-2">
				<pre className="whitespace-pre-wrap break-words font-sans text-xs text-foreground">
					{item.proposedText || t('autonomy.rehearsals.noText')}
				</pre>
			</div>
			{mode === 'none' ? (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<Button
						type="button"
						size="sm"
						onClick={() => void send({ verdict: 'good' })}
						disabled={verdict.isPending}
					>
						{t('autonomy.rehearsals.good')}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setMode('edit')}
						disabled={verdict.isPending}
					>
						{t('shared:action.edit')}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setMode('reject')}
						disabled={verdict.isPending}
					>
						{t('autonomy.rehearsals.reject')}
					</Button>
				</div>
			) : mode === 'edit' ? (
				<div className="mt-2 flex flex-col gap-2">
					<Textarea
						aria-label={t('autonomy.rehearsals.editedText')}
						value={editedText}
						onChange={(e) => setEditedText(e.target.value)}
						rows={4}
					/>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							onClick={() => void send({ verdict: 'edit', edited_text: editedText })}
							disabled={verdict.isPending || editedText.trim() === ''}
						>
							{t('autonomy.rehearsals.saveEdit')}
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => setMode('none')}>
							{t('shared:action.cancel')}
						</Button>
					</div>
				</div>
			) : (
				<div className="mt-2 flex flex-col gap-2">
					<Input
						aria-label={t('autonomy.rehearsals.whyReject')}
						value={reason}
						onChange={(e) => setReason(e.target.value)}
						placeholder={t('autonomy.rehearsals.whyRejectOptional')}
					/>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="destructive"
							onClick={() => void send({ verdict: 'reject', reason: reason.trim() || undefined })}
							disabled={verdict.isPending}
						>
							{t('autonomy.rehearsals.rejectRun')}
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => setMode('none')}>
							{t('shared:action.cancel')}
						</Button>
					</div>
				</div>
			)}
		</div>
	)
}

function PilotSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
	const { t } = useTranslation('area')
	return (
		<Section title={t('autonomy.pilot.title')} intro={t('autonomy.pilot.intro')}>
			{data.pilot.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t('autonomy.pilot.empty')}</p>
			) : (
				<ul className="flex flex-col gap-1">
					{data.pilot.map((flow) => (
						<li key={flow.id}>
							<Link
								to="/$workspaceId/loops/$loopId"
								params={{ workspaceId, loopId: flow.id }}
								className="text-sm text-foreground underline-offset-2 hover:underline"
							>
								{flow.title}
							</Link>
						</li>
					))}
				</ul>
			)}
		</Section>
	)
}

function LimitsSection({ data }: { data: MandatesOverviewData }) {
	const { t } = useTranslation('area')
	return (
		<Section title={t('autonomy.limits.title')} intro={t('autonomy.limits.intro')}>
			<ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground">
				{data.limits.map((limit) => (
					<li key={limit}>{limit}</li>
				))}
			</ul>
		</Section>
	)
}

type MandatesOverviewData = MandatesOverviewResponse
