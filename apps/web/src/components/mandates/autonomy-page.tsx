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
import { useWorkspace } from '@/lib/workspace-context'
import {
	AGENT_ACCESS_LABELS,
	type AgentAccessLevel,
	agentAccessChoices,
	agentGroupLevelChoices,
} from '@maskin/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

const TIER_LABELS: Record<MandateTierValue, string> = {
	ask: 'Ask',
	check_then_do: 'Check then do',
	do_and_tell: 'Do and tell',
}

const AUDIENCE_LABELS: Record<MandateAudienceValue, string> = {
	internal: 'Inside the workspace',
	existing_thread: 'Existing thread',
	warm_contact: 'Warm contact',
	first_contact: 'First contact',
	public: 'Public',
}

const INITIATOR_LABELS: Record<MandateInitiatorValue, string> = {
	person: 'A person started it',
	routine: 'A scheduled routine',
	agent: 'Another agent',
	unknown: 'Unknown',
}

const SOURCE_LABELS: Record<string, string> = {
	starting: 'Starting row',
	person: 'Set by a person',
	earned: 'Earned',
	system: 'Lowered by the system',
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
	const overview = useMandatesOverview(workspaceId)
	return (
		<div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 py-6">
			<header className="flex flex-col gap-1">
				<h1 className="text-xl font-semibold text-foreground">What agents may do alone</h1>
				<p className="max-w-prose text-sm text-muted-foreground">
					Set how far each tool group may act without a person: Read, Ask, Check then do or Do and
					tell. This page also lists every exception, the floors that no setting lifts, and where
					the checker has earned a standing rule.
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
				errorTitle="Couldn't load the ladder"
				isEmpty={() => false}
				empty={<EmptyState title="Nothing to show yet" description="" />}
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
		onError: (err: Error) => toast.error(err.message || 'Could not change the level'),
	})

	const grantOf = (integrationId: string, agentId: string) =>
		data.grants.find((g) => g.integrationId === integrationId && g.agentId === agentId)

	if (data.ladder.length === 0) {
		return (
			<Section title="The ladder">
				<EmptyState
					title="No tool server is connected"
					description="Connect one in Settings, Integrations, and its tool groups show here."
				/>
			</Section>
		)
	}

	return (
		<Section title="The ladder" intro={data.notes.effective}>
			<div className="flex flex-col gap-4">
				{data.ladder.map((integration) => (
					<div key={integration.integrationId} className="rounded-xl border border-border bg-card">
						<div className="border-b border-border-subtle px-4 py-3">
							<p className="text-sm font-semibold text-foreground">{integration.name}</p>
							{integration.wholeIntegration ? (
								<p className="text-xs text-muted-foreground">
									This server has no named groups, so every write follows one level.
								</p>
							) : null}
						</div>
						{!integration.wholeIntegration ? (
							<div className="border-b border-border-subtle px-4 py-3">
								<div className="mb-2 flex flex-wrap items-center gap-2">
									<span className="text-sm font-medium text-foreground">Whole server</span>
									<Badge variant="outline">Off detaches it; a group can be tighter</Badge>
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
													<SelectTrigger size="pill" aria-label={`Whole server for ${agent.name}`}>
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
											<Badge variant="outline">Read or Full only</Badge>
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
														<Badge variant="ghost">Off</Badge>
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
																aria-label={`${group.label} for ${cell.agentName}`}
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
	const save = useSaveMandateRow(workspaceId)
	const [form, setForm] = useState<RowFormState | null>(null)
	const [previewBody, setPreviewBody] = useState<MandateRowBody | null>(null)
	const preview = useMandatePreview(workspaceId, previewBody)
	const revoke = useMutation({
		mutationFn: (id: string) => api.mandates.revokeRow(workspaceId, id),
		onError: (err: Error) => toast.error(err.message || 'Could not revoke the rule'),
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
			toast.error((err as Error).message || 'Could not save the rule')
		}
	}

	const revokeRow = async (id: string) => {
		if (!window.confirm('Revoke this rule? The next action runs with the group level alone.'))
			return
		try {
			await revoke.mutateAsync(id)
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
		} catch {
			// The toast in the mutation's onError names the cause.
		}
	}

	return (
		<Section
			title="Exception rows"
			intro="A row tightens a group's level for one agent, kind, audience or initiator. Read is never lifted, and a row never raises a level."
		>
			{data.rows.length === 0 ? (
				<EmptyState
					title="No exception rows"
					description="Every group follows its own level. Add a row to tighten one case."
				/>
			) : (
				<div className="flex flex-col gap-2">
					{data.rows.map((row) => (
						<div key={row.id} className="rounded-xl border border-border bg-card px-4 py-3">
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-sm font-semibold text-foreground">{row.kindLabel}</span>
								<Badge variant="secondary">{row.tierLabel}</Badge>
								<Badge variant="outline">{SOURCE_LABELS[row.source] ?? row.source}</Badge>
								<span className="text-xs text-muted-foreground">
									{row.agentName ?? 'All agents'}
									{row.audience ? ` · ${AUDIENCE_LABELS[row.audience]}` : ''}
									{row.initiator ? ` · ${INITIATOR_LABELS[row.initiator]}` : ''}
								</span>
								{data.canEdit ? (
									<div className="ml-auto flex items-center gap-1">
										<Button type="button" size="sm" variant="ghost" onClick={() => startEdit(row)}>
											Edit
										</Button>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											onClick={() => void revokeRow(row.id)}
										>
											<Trash2 className="h-4 w-4" aria-hidden />
											Revoke
										</Button>
									</div>
								) : null}
							</div>
							<div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
								{row.maxAmount !== null ? <span>Up to {row.maxAmount}</span> : null}
								{row.maxPerDay !== null ? <span>{row.maxPerDay} a day</span> : null}
								<span>
									Answer:{' '}
									{summarizeEffective(row.effective.map((e) => `${e.rungLabel} (${e.causeLabel})`))}
								</span>
							</div>
							<p className="mt-1 text-xs text-muted-foreground">{barSummary(row.bar)}</p>
							{row.history.length > 0 ? (
								<p className="mt-1 text-xs text-muted-foreground">
									{row.history
										.slice(0, 4)
										.map(
											(h) =>
												`${h.kind === 'dropped' ? 'Dropped' : 'Put back'}${h.from && h.to ? ` ${h.from} to ${h.to}` : ''}${h.cause ? `: ${h.cause}` : ''}`,
										)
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
							{form?.editingId ? 'Edit a rule' : 'Add a rule'}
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
							{form ? 'Close' : 'Add a rule'}
						</Button>
					</div>
					{form ? (
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<FieldSelect
								label="Agent"
								disabled={form.editingId !== null}
								value={form.agentId ?? 'all'}
								onChange={(v) => setForm({ ...form, agentId: v === 'all' ? null : v })}
								options={[
									{ value: 'all', label: 'All agents' },
									...data.agents.map((a) => ({ value: a.id, label: a.name })),
								]}
							/>
							<FieldSelect
								label="Kind"
								disabled={form.editingId !== null}
								value={form.kind}
								onChange={(v) => setForm({ ...form, kind: v })}
								options={data.kindChoices.map((k) => ({ value: k.kind, label: k.label }))}
							/>
							<FieldSelect
								label="Audience"
								disabled={form.editingId !== null}
								value={form.audience ?? 'any'}
								onChange={(v) =>
									setForm({ ...form, audience: v === 'any' ? null : (v as MandateAudienceValue) })
								}
								options={[
									{ value: 'any', label: 'Any audience' },
									...Object.entries(AUDIENCE_LABELS).map(([value, label]) => ({ value, label })),
								]}
							/>
							<FieldSelect
								label="Who started it"
								disabled={form.editingId !== null}
								value={form.initiator ?? 'any'}
								onChange={(v) =>
									setForm({ ...form, initiator: v === 'any' ? null : (v as MandateInitiatorValue) })
								}
								options={[
									{ value: 'any', label: 'Anyone' },
									...Object.entries(INITIATOR_LABELS).map(([value, label]) => ({ value, label })),
								]}
							/>
							<FieldSelect
								label="Tier"
								value={form.tier}
								onChange={(v) => setForm({ ...form, tier: v as MandateTierValue })}
								options={Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label }))}
							/>
							<div className="flex flex-col gap-1 text-xs text-muted-foreground">
								Max amount
								<Input
									type="number"
									min={0}
									aria-label="Max amount"
									value={form.maxAmount}
									onChange={(e) => setForm({ ...form, maxAmount: e.target.value })}
									placeholder="No limit"
								/>
							</div>
							<div className="flex flex-col gap-1 text-xs text-muted-foreground">
								Max per day
								<Input
									type="number"
									min={1}
									aria-label="Max per day"
									value={form.maxPerDay}
									onChange={(e) => setForm({ ...form, maxPerDay: e.target.value })}
									placeholder="No limit"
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
									Preview the change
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
									Save rule
								</Button>
								{preview.data ? (
									<p className="text-xs text-muted-foreground">{preview.data.summary}</p>
								) : (
									<p className="text-xs text-muted-foreground">
										Preview the change first. It reads the last 30 decisions of this kind.
									</p>
								)}
							</div>
						</div>
					) : null}
				</div>
			) : null}
			<p className="text-xs text-muted-foreground">
				Preview replays the last 30 decisions of this kind against the edited row. It reads only:
				nothing is sent, held or changed.
			</p>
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

function summarizeEffective(lines: string[]): string {
	const unique = [...new Set(lines)]
	if (unique.length === 1) return unique[0] as string
	return unique.slice(0, 2).join(' · ') + (unique.length > 2 ? ` · ${unique.length - 2} more` : '')
}

const percent = (rate: number | null): string =>
	rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`

const barSummary = (bar: MandateRehearsalBar): string =>
	`Rehearsal bar: ${bar.hardCases} of ${bar.needed} cases edited or rejected, false pass ${percent(bar.falsePassRate)}. ${bar.reason}`

function OffersSection({
	workspaceId,
	data,
}: {
	workspaceId: string
	data: MandatesOverviewResponse
}) {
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
		<Section
			title="Standing rules the checker earned"
			intro="After 10 approvals in a row where the checker agreed, the digest offers a standing rule. One tap writes it, marked earned."
		>
			{data.offers.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					No kind has 10 clean approvals where the checker agreed yet.
				</p>
			) : (
				<div className="flex flex-col gap-2">
					{data.offers.map((offer) => (
						<div
							key={offer.key}
							className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3"
						>
							<span className="text-sm text-foreground">
								{offer.agentName} · {offer.kindLabel} · {AUDIENCE_LABELS[offer.audience]}
							</span>
							<Badge variant="secondary">{offer.clean} clean</Badge>
							<Button
								type="button"
								size="sm"
								className="ml-auto"
								onClick={() => accept(offer)}
								disabled={!data.canEdit || save.isPending}
							>
								Make it a standing rule
							</Button>
						</div>
					))}
				</div>
			)}
		</Section>
	)
}

function FloorsSection({ data }: { data: MandatesOverviewResponse }) {
	return (
		<Section
			title="Fixed floors"
			intro="No level, row, standing rule, chat Allow or window release lifts these. Only a person's tap on the exact text does."
		>
			<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
				{data.floors.map((floor) => (
					<div
						key={floor.id}
						className="flex items-center gap-2 rounded-lg border border-border-subtle px-3 py-2 text-sm text-foreground"
					>
						<Badge variant="destructive">Fixed</Badge>
						{floor.label}
					</div>
				))}
			</div>
		</Section>
	)
}

function CheckerSection({ data }: { data: MandatesOverviewResponse }) {
	return (
		<Section
			title="How often the checker agreed"
			intro="Per kind: the cases a person judged, how often the checker agreed, and where it passed what a person edited or failed what a person approved."
		>
			{data.checker.length === 0 ? (
				<p className="text-sm text-muted-foreground">No judged cases yet.</p>
			) : (
				<div className="overflow-x-auto rounded-xl border border-border">
					<table className="w-full min-w-[28rem] text-sm">
						<thead className="bg-secondary text-left text-xs text-muted-foreground">
							<tr>
								<th className="px-3 py-2 font-medium">Kind</th>
								<th className="px-3 py-2 font-medium">Cases</th>
								<th className="px-3 py-2 font-medium">Agreed</th>
								<th className="px-3 py-2 font-medium">False passes</th>
								<th className="px-3 py-2 font-medium">False blocks</th>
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
										{stat.cases > 0 ? `${Math.round((stat.agreement / stat.cases) * 100)}%` : '—'}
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
	return (
		<Section
			title="Rehearsals"
			intro="A flow in rehearsal captures each write instead of sending it. Per kind: how many runs he has judged and how often the checker passed one he then edited or rejected. Every run waiting for a verdict is below, with the exact text the agent would have sent."
		>
			<RehearsalStatsTable stats={data.rehearsal} />
			{data.canEdit ? (
				data.rehearsals.length === 0 ? (
					<p className="text-sm text-muted-foreground">Nothing waits for a verdict.</p>
				) : (
					<div className="flex flex-col gap-2">
						{data.rehearsals.map((item) => (
							<PendingRehearsalCard key={item.caseId} workspaceId={workspaceId} item={item} />
						))}
					</div>
				)
			) : (
				<p className="text-sm text-muted-foreground">
					Only an owner or admin can judge a rehearsed run.
				</p>
			)}
			<p className="text-xs text-muted-foreground">
				The bar is fixed: a kind needs {data.rows[0]?.bar.needed ?? 30} cases a person edited or
				rejected and a false pass rate under {percent(data.rows[0]?.bar.falsePassBar ?? 0.02)}{' '}
				before a row can move off Ask. A verdict never sends anything and never releases a fixed
				floor.
			</p>
		</Section>
	)
}

function RehearsalStatsTable({ stats }: { stats: MandateRehearsalStat[] }) {
	if (stats.length === 0) {
		return <p className="text-sm text-muted-foreground">No rehearsed runs yet.</p>
	}
	return (
		<div className="overflow-x-auto rounded-xl border border-border">
			<table className="w-full min-w-[28rem] text-sm">
				<thead className="bg-secondary text-left text-xs text-muted-foreground">
					<tr>
						<th className="px-3 py-2 font-medium">Kind</th>
						<th className="px-3 py-2 font-medium">Runs judged</th>
						<th className="px-3 py-2 font-medium">Waiting</th>
						<th className="px-3 py-2 font-medium">False passes</th>
						<th className="px-3 py-2 font-medium">False pass rate</th>
					</tr>
				</thead>
				<tbody className="divide-y divide-border-subtle">
					{stats.map((stat) => (
						<tr key={stat.kind}>
							<td className="px-3 py-2 text-foreground">{stat.kindLabel}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.cases}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.pending}</td>
							<td className="px-3 py-2 text-muted-foreground">{stat.falsePasses}</td>
							<td className="px-3 py-2 text-muted-foreground">{percent(stat.falsePassRate)}</td>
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
			toast.error((err as Error).message || 'Could not save the verdict')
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
						{item.flowTitle ?? 'Flow'}
					</Link>
				) : null}
				<span className="ml-auto text-xs text-muted-foreground">
					<RelativeTime date={item.createdAt} />
				</span>
			</div>
			<div className="mt-2 max-h-60 overflow-auto rounded-lg bg-muted px-3 py-2">
				<pre className="whitespace-pre-wrap break-words font-sans text-xs text-foreground">
					{item.proposedText || 'No text, a tool call with no arguments.'}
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
						Good
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setMode('edit')}
						disabled={verdict.isPending}
					>
						Edit
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setMode('reject')}
						disabled={verdict.isPending}
					>
						Reject
					</Button>
				</div>
			) : mode === 'edit' ? (
				<div className="mt-2 flex flex-col gap-2">
					<Textarea
						aria-label="Edited text"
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
							Save edit
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => setMode('none')}>
							Cancel
						</Button>
					</div>
				</div>
			) : (
				<div className="mt-2 flex flex-col gap-2">
					<Input
						aria-label="Why reject it"
						value={reason}
						onChange={(e) => setReason(e.target.value)}
						placeholder="Why reject it (optional)"
					/>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="destructive"
							onClick={() => void send({ verdict: 'reject', reason: reason.trim() || undefined })}
							disabled={verdict.isPending}
						>
							Reject run
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => setMode('none')}>
							Cancel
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
	return (
		<Section
			title="The pilot cap"
			intro="A flow in pilot holds its outbound steps. The cap lives on the flow and is not edited here."
		>
			{data.pilot.length === 0 ? (
				<p className="text-sm text-muted-foreground">No flow is in pilot.</p>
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
	return (
		<Section
			title="What the gate cannot reach"
			intro="Stated plainly, so the page never promises more than the gate holds."
		>
			<ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground">
				{data.limits.map((limit) => (
					<li key={limit}>{limit}</li>
				))}
			</ul>
		</Section>
	)
}

type MandatesOverviewData = MandatesOverviewResponse
