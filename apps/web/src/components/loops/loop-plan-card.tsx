import { ActorAvatar } from '@/components/shared/actor-avatar'
import { StatusBadge } from '@/components/shared/status-badge'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useIntegrations, useProviders } from '@/hooks/use-integrations'
import { cn } from '@/lib/cn'
import {
	type LoopPlan,
	describeLoopPlan,
	describeStop,
	describeTriggerActions,
	describeTriggerStart,
	summariseLoopPlan,
} from '@/lib/loop-plan'
import { getRequiredIntegrationsForPlan } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Check, Plus } from 'lucide-react'
import { useState } from 'react'

export function defaultLoopName(plan: LoopPlan): string {
	const base = plan.objectTypes[0]?.name ?? 'Flow'
	return `${base} flow`
}

/** Plain section title: sentence case, 12px semibold, a real h4. */
function SectionTitle({ children, className }: { children: string; className?: string }) {
	return <h4 className={cn('text-xs font-semibold text-foreground', className)}>{children}</h4>
}

// Creating a flow persists the flow object and the plan snapshot it was drawn
// from. It does not yet attach the item type, steps and agent the card lists,
// so this copy must not claim the flow is running: a flow with no trigger
// attached will never fire, and `LoopFirstRunBanner` on the detail page says
// exactly that.
const CREATED_DESCRIPTION =
	'Saved, along with the plan it was drawn from. Nothing runs yet: the item type, steps and agent below are a preview until they are attached to the flow.'

/** Providers the plan needs that this workspace has not connected yet, by
 *  display name. Shared by the pinned row, the footer line and the Create gate
 *  so all three always agree. */
function useMissingIntegrations(plan: LoopPlan, workspaceId: string) {
	const { data: providers } = useProviders()
	const { data: integrations } = useIntegrations(workspaceId)
	const providerByName = new Map((providers ?? []).map((p) => [p.name, p]))
	const connectedNames = new Set(
		(integrations ?? []).filter((row) => row.status === 'active').map((row) => row.provider),
	)
	const known = getRequiredIntegrationsForPlan(plan.triggers).filter((name) =>
		providerByName.has(name),
	)
	const missing = known
		.filter((name) => !connectedNames.has(name))
		.map((name) => providerByName.get(name)?.displayName ?? name)
	return { known, missing, providerByName, connectedNames }
}

export interface LoopPlanCardProps {
	plan: LoopPlan
	onCreate: () => void
	onStartOver: () => void
	creating?: boolean
	created?: boolean
	createdId?: string | null
	workspaceId: string
}

export function LoopPlanCard({
	plan,
	onCreate,
	onStartOver,
	creating,
	created,
	createdId,
	workspaceId,
}: LoopPlanCardProps) {
	const canWrite = useCanWrite()
	const { missing } = useMissingIntegrations(plan, workspaceId)
	const [skipped, setSkipped] = useState(false)
	const blocked = missing.length > 0 && !skipped
	const title = created ? 'Flow created' : defaultLoopName(plan)
	const stop = describeStop(plan)
	const newTypes = plan.objectTypes.filter((t) => t.isNew && !t.readOnly)
	// Below md the footer is a bar fixed to the bottom of the screen, so the card
	// keeps room under its last section for it.
	const barOnPhone = !created
	return (
		<div
			className={cn(
				'flex flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm',
				barOnPhone && 'max-md:mb-[calc(7rem+env(safe-area-inset-bottom))]',
			)}
		>
			<div className="flex flex-col gap-2 border-b border-border px-5 py-4">
				<div className="flex items-center gap-2">
					{created ? <Check size={14} className="shrink-0 text-success" aria-hidden /> : null}
					<span className="text-xs font-semibold text-muted-foreground">
						{created ? 'Flow created' : 'Proposed flow'}
					</span>
					<span className="ml-auto text-[11px] text-muted-foreground">
						{created ? 'Created' : 'Not created yet'}
					</span>
				</div>
				<h3
					id="flow-plan-title"
					tabIndex={-1}
					className="text-base font-semibold tracking-tight text-foreground focus:outline-none"
				>
					{title}
				</h3>
				<p className="text-xs leading-relaxed text-muted-foreground">
					{created ? CREATED_DESCRIPTION : describeLoopPlan(plan)}
				</p>
				{created && (
					<p className="text-xs font-semibold leading-relaxed text-foreground">
						{missing.length > 0
							? `Next: connect ${missing.join(', ')} so the triggers can fire.`
							: 'Next: open the flow and attach its triggers.'}
					</p>
				)}
			</div>

			<div className="flex flex-col gap-5 px-5 py-4 md:max-h-[50vh] md:overflow-y-auto lg:max-h-[60vh]">
				<section>
					<SectionTitle>What starts it</SectionTitle>
					<div className="mt-2 flex flex-col gap-1.5">
						{plan.triggers.length === 0 ? (
							<p className="text-sm text-muted-foreground">Nothing starts this flow yet.</p>
						) : (
							plan.triggers.map((t, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: plan-derived triggers have no stable id and order is deterministic
								<p key={i} className="text-sm leading-relaxed text-foreground">
									{describeTriggerStart(t)}
									{t.kindLabel === 'EVENT' && (
										<span className="text-muted-foreground"> Your words, from the sentence.</span>
									)}
								</p>
							))
						)}
					</div>
				</section>

				<section>
					<SectionTitle>Who does the work</SectionTitle>
					<div className="mt-2 flex flex-col gap-2.5">
						{plan.agents.length === 0 ? (
							<p className="text-sm text-muted-foreground">No agent assigned yet.</p>
						) : (
							plan.agents.map((a, i) => {
								const actions = Array.from(
									new Set(
										plan.triggers
											.filter((t) => t.targetAgent === a.name)
											.flatMap((t) => describeTriggerActions(t, plan)),
									),
								)
								const role = `${a.role.charAt(0).toUpperCase()}${a.role.slice(1)}`
								return (
									<div
										// biome-ignore lint/suspicious/noArrayIndexKey: plan-derived agents have no stable id and order is deterministic
										key={i}
										className="flex items-start gap-2.5"
									>
										<ActorAvatar name={a.name} type="agent" />
										<div className="min-w-0 flex-1">
											<p className="text-sm font-semibold text-foreground">{a.name}</p>
											<p className="text-xs leading-relaxed text-muted-foreground">
												{actions.length > 0
													? `${role}, then ${actions.join(' and ')}.`
													: `${role}.`}{' '}
												{a.count} {a.count === 1 ? 'step' : 'steps'}.
											</p>
										</div>
									</div>
								)
							})
						)}
					</div>
				</section>

				<section>
					<SectionTitle>When it stops for you</SectionTitle>
					{stop ? (
						<div className="mt-2 rounded-xl border border-ask-border bg-ask-surface px-3 py-2.5">
							<p className="text-sm leading-relaxed text-foreground">{stop}</p>
						</div>
					) : (
						<div className="mt-2 flex flex-col gap-1">
							<p className="text-sm leading-relaxed text-foreground">
								It does not stop for you. It runs on its own.
							</p>
							<p className="text-xs leading-relaxed text-muted-foreground">
								Want to decide something first? Use “Ask me before it publishes” on the left.
							</p>
						</div>
					)}
				</section>

				{newTypes.length > 0 && (
					<section>
						<SectionTitle>This adds a new type of item</SectionTitle>
						<div className="mt-2 flex flex-col gap-3">
							{newTypes.map((t, i) => (
								<div key={`${t.type}-${i}`} className="flex flex-col gap-2">
									<p className="text-sm leading-relaxed text-foreground">
										{t.name} does not exist in your workspace yet. Creating this flow adds it, with{' '}
										{t.stateChain.length} {t.stateChain.length === 1 ? 'state' : 'states'}.
									</p>
									{t.stateChain.length > 0 && (
										<div className="flex flex-wrap items-center gap-1.5">
											{t.stateChain.map((state, si) => (
												<span key={state} className="inline-flex items-center gap-1.5">
													<StatusBadge status={state} />
													{si < t.stateChain.length - 1 && (
														<span aria-hidden className="text-xs text-muted-foreground">
															→
														</span>
													)}
												</span>
											))}
										</div>
									)}
								</div>
							))}
						</div>
					</section>
				)}
			</div>

			{!created && plan.triggers.length > 0 && (
				<NeedsConnectedSection
					plan={plan}
					workspaceId={workspaceId}
					skipped={skipped}
					onSkip={() => setSkipped(true)}
				/>
			)}

			<div
				className={cn(
					'flex flex-wrap items-center gap-2 border-t border-border bg-muted px-5 py-3.5',
					barOnPhone &&
						'max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-30 max-md:bg-background max-md:px-4 max-md:pt-3 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))]',
				)}
			>
				{created ? (
					<>
						<Button size="sm" className="max-md:min-h-11" asChild>
							<Link
								to="/$workspaceId/loops/$loopId"
								params={{ workspaceId, loopId: createdId ?? '' }}
							>
								Open flow
							</Link>
						</Button>
						<Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onStartOver}>
							Start over
						</Button>
					</>
				) : (
					<>
						<FooterSummary plan={plan} workspaceId={workspaceId} blocked={blocked} />
						<Button
							size="sm"
							variant="ghost"
							className="max-md:min-h-11"
							onClick={onStartOver}
							disabled={creating}
						>
							Start over
						</Button>
						<ViewerTooltip>
							<Button
								size="sm"
								className="max-md:min-h-11 max-md:flex-1"
								onClick={onCreate}
								disabled={creating || !canWrite || blocked}
							>
								{creating ? (
									'Creating…'
								) : (
									<>
										<Plus size={14} className="mr-1" aria-hidden />
										Create flow
									</>
								)}
							</Button>
						</ViewerTooltip>
					</>
				)}
			</div>
		</div>
	)
}

/**
 * Needs connecting first — D9 section, rendered under the plan sections.
 *
 * Requirements are derived from the plan by the shared helper
 * `getRequiredIntegrationsForPlan` — same import trigger-runner uses at
 * create time. Connected state is the current workspace's integrations list
 * filtered to active rows. A missing chip carries an inline **Connect**
 * that opens the workspace's integrations settings page in a new tab; the
 * chip auto-flips to ✓ connected on return via TanStack Query's window-focus
 * refetch (no page reload of /loops/new).
 */
function NeedsConnectedSection({
	plan,
	workspaceId,
	skipped,
	onSkip,
}: {
	plan: LoopPlan
	workspaceId: string
	skipped: boolean
	onSkip: () => void
}) {
	const { known, missing, providerByName, connectedNames } = useMissingIntegrations(
		plan,
		workspaceId,
	)

	if (known.length === 0) {
		return (
			<section aria-label="Integrations required" className="border-t border-border px-5 py-3.5">
				<SectionTitle>Needs connecting first</SectionTitle>
				<p className="mt-2 text-xs leading-snug text-muted-foreground">
					Nothing to connect. This flow runs on Maskin alone.
				</p>
			</section>
		)
	}

	return (
		<section aria-label="Integrations required" className="border-t border-border px-5 py-3.5">
			<div className="flex items-center gap-2">
				<SectionTitle>Needs connecting first</SectionTitle>
				{missing.length > 0 && !skipped && (
					<Button size="sm" variant="ghost" className="ml-auto max-md:min-h-11" onClick={onSkip}>
						Skip for now
					</Button>
				)}
			</div>
			{missing.length > 0 && (
				<p className="mt-1.5 text-xs leading-snug text-muted-foreground">
					{skipped
						? 'Skipped. The flow is created, but these steps cannot run until they are connected.'
						: `Connect ${joinList(missing)}, or skip it, to create the flow.`}
				</p>
			)}
			<ul className="mt-2 flex flex-col gap-1.5">
				{known.map((providerName) => {
					const provider = providerByName.get(providerName)
					const label = provider?.displayName ?? providerName
					const connected = connectedNames.has(providerName)
					return (
						<li
							key={providerName}
							className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5"
						>
							<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
								{label}
							</span>
							{connected ? (
								<span
									className="inline-flex shrink-0 items-center gap-1 rounded-md bg-success/10 px-1.5 py-1 text-xs font-semibold text-success"
									aria-label={`${label} connected`}
								>
									<Check size={12} aria-hidden />
									Connected
								</span>
							) : (
								<>
									<span
										className="inline-flex shrink-0 items-center gap-1 rounded-md bg-warning/10 px-1.5 py-1 text-xs font-semibold text-warning"
										aria-label={`${label} not connected`}
									>
										Not connected
									</span>
									{/* Opens in a new tab so /loops/new stays mounted; the window-focus
									 *  refetch flips the row to connected on return. Plain `<a>`: the typed
									 *  Link on the integrations route demands its search schema. */}
									<Button size="sm" variant="outline" className="max-md:min-h-11" asChild>
										<a
											href={`/${workspaceId}/settings/integrations`}
											target="_blank"
											rel="noreferrer"
										>
											Connect
										</a>
									</Button>
								</>
							)}
						</li>
					)
				})}
			</ul>
		</section>
	)
}

/** Footer sentence. Below md the footer is the fixed bar, which carries a one
 *  line reminder instead of the counts. */
function FooterSummary({
	plan,
	workspaceId,
	blocked,
}: {
	plan: LoopPlan
	workspaceId: string
	blocked: boolean
}) {
	const { missing } = useMissingIntegrations(plan, workspaceId)
	const connectList = joinList(missing)
	return (
		<>
			<span className="mr-auto min-w-[180px] flex-1 text-[11px] leading-relaxed text-muted-foreground max-md:hidden">
				{blocked ? `Connect ${connectList} to enable this flow.` : summariseLoopPlan(plan)}
			</span>
			<span className="basis-full text-[11px] leading-relaxed text-muted-foreground md:hidden">
				{blocked
					? `Connect ${connectList} or skip it first.`
					: 'Nothing is created until you press Create flow.'}
			</span>
		</>
	)
}

function joinList(names: string[]): string {
	if (names.length <= 1) return names[0] ?? ''
	return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}
