import { Composer } from '@/components/chat/chat'
import { PageHeader } from '@/components/layout/page-header'
import { FlowLimitNotice } from '@/components/loops/flow-limit-notice'
import { LoopPlanCard, defaultLoopName } from '@/components/loops/loop-plan-card'
import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useCreateObject } from '@/hooks/use-objects'
import { trackLoopCreatedViaLanguage } from '@/lib/analytics'
import { ApiError } from '@/lib/api'
import { EMPTY_CHAT_SELECTION } from '@/lib/chat-selection'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { type LoopPlan, joinWithAnd, parseLoopDescription } from '@/lib/loop-plan'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { AlertCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

// The sentences below are read by the flow parser, which understands English cue words. They are
// therefore sent as written, in English, in every interface language. Only the label a person
// reads on a chip is translated; the clause the chip adds to the sentence is not.
const EXAMPLE_SENTENCES = [
	'Notify me weekly with a summary of new customer feedback, and triage anything at risk.',
	'Have a triage agent review every new feedback item when it comes in.',
	'Track bets and tell me before anything goes at risk or needs a rescue.',
]

// Needs-more state. A sentence with no `when` clause and no stop point can't
// be drawn as a flow — these chips name the two things that are missing and
// append the clause so the parser can re-read the sentence.
const FILL_IN_CHIPS = [
	{ labelKey: 'flow.new.fillComesIn', clause: 'when it comes in' },
	{ labelKey: 'flow.new.fillChangesState', clause: 'when it changes status' },
	{ labelKey: 'flow.new.fillAskBefore', clause: 'and ask me before it goes out' },
] as const

// Refine chips — offered once a plan exists, so the next utterance is still
// language rather than a form.
const REFINE_CHIPS = [
	{ labelKey: 'flow.new.refineSummary', clause: 'and send me a weekly summary' },
	{ labelKey: 'flow.new.refineAsk', clause: 'and ask me before it publishes' },
	{ labelKey: 'flow.new.refineClose', clause: 'and notify me when it closes' },
] as const

const PRIMER = [
	{ labelKey: 'flow.new.primerStartsLabel', bodyKey: 'flow.new.primerStartsBody' },
	{ labelKey: 'flow.new.primerWorkLabel', bodyKey: 'flow.new.primerWorkBody' },
	{ labelKey: 'flow.new.primerStopsLabel', bodyKey: 'flow.new.primerStopsBody' },
] as const

export const Route = createFileRoute('/_authed/$workspaceId/loops/new')({
	component: LoopBuilderPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

interface ThreadItem {
	role: 'user' | 'plan'
	content: string
}

function LoopBuilderPage() {
	const { t } = useTranslation('agents')
	useDocumentTitle(t('flow.new.title'))
	const { workspaceId, workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const createObject = useCreateObject(workspaceId)

	// The workspace's own per-type status vocabulary — both the state chain the
	// plan proposes and the "adds a new type of item" signal are derived from it.
	const statusChains = useMemo(
		() => (workspace.settings as { statuses?: Record<string, string[]> } | undefined)?.statuses,
		[workspace.settings],
	)

	const [thread, setThread] = useState<ThreadItem[]>([])
	const [utterance, setUtterance] = useState('')
	const [plan, setPlan] = useState<LoopPlan | null>(null)
	const [createdId, setCreatedId] = useState<string | null>(null)
	const [creating, setCreating] = useState(false)
	// Reading: the sentence is being parsed. The only state that pulses.
	const [reading, setReading] = useState(false)
	const [readFailed, setReadFailed] = useState(false)
	// Below md the composer folds away once a plan exists.
	const [editingSentence, setEditingSentence] = useState(false)

	// Reads the sentence on its own tick so the Reading state is on screen while
	// it runs. A failed read keeps nothing half-built: the old plan is dropped,
	// and the rejection leaves the sentence in the composer box.
	const readSentence = useCallback(
		(description: string, options: { addToThread: boolean }) =>
			new Promise<void>((resolve, reject) => {
				setUtterance(description)
				setCreatedId(null)
				setReadFailed(false)
				setReading(true)
				setEditingSentence(false)
				if (options.addToThread) {
					setThread((prev) => [...prev, { role: 'user', content: description }])
				}
				setTimeout(() => {
					try {
						setPlan(parseLoopDescription(description, { statusChains }))
						setThread((prev) => [...prev, { role: 'plan', content: 'I drafted a flow from that.' }])
						setReading(false)
						resolve()
					} catch {
						setPlan(null)
						setReading(false)
						setReadFailed(true)
						reject(new Error(i18n.t('agents:flow.new.readError')))
					}
				}, 0)
			}),
		[statusChains],
	)

	const handleSend = useCallback(
		(content: string) => readSentence(content, { addToThread: true }),
		[readSentence],
	)

	// Example cards and chips have no composer box to keep a draft in, so a
	// failed read is shown by the error card and its Try again button.
	const handleSendFromChip = useCallback(
		(content: string) => {
			handleSend(content).catch(() => {})
		},
		[handleSend],
	)

	// Chips extend the sentence the operator already said rather than replacing
	// it — the flow is still built from one continuous piece of language.
	const extendUtterance = useCallback(
		(clause: string) => {
			const base = utterance.trim().replace(/[.!?]+$/, '')
			handleSendFromChip(base ? `${base} ${clause}.` : `${clause}.`)
		},
		[utterance, handleSendFromChip],
	)

	const retryRead = useCallback(() => {
		readSentence(utterance, { addToThread: false }).catch(() => {})
	}, [readSentence, utterance])

	const resetAll = useCallback(() => {
		setPlan(null)
		setUtterance('')
		setCreatedId(null)
		setThread([])
		setReading(false)
		setReadFailed(false)
		setEditingSentence(false)
	}, [])

	const handleCreate = useCallback(async () => {
		// Drafting a sentence is local; only creating the flow is a write.
		if (!plan || creating || !canWrite) return
		const title = defaultLoopName(plan)
		setCreating(true)
		try {
			const created = await createObject.mutateAsync({
				type: 'loop',
				title,
				// New flows start on the lowest live rung of the autonomy ladder, the
				// same as marketplace installs and bootstrap-seeded loops. The
				// pre-#1396 'running' status no longer exists and POST /api/objects
				// rejects it with a 400.
				status: 'pilot',
				// safeMetadataSchema only accepts primitives/arrays — store the plan
				// snapshot as a JSON string so the created loop carries the exact
				// preview (object types + state chain, triggers, agents, stop point).
				// `plan_source` is the sentence the plan was parsed from. Loop detail
				// refines the loop by appending a clause to it and re-reading the
				// whole sentence — without it, a fragment like "Ask me before
				// anything ships" parses standalone and replaces the plan instead of
				// refining it.
				metadata: { plan: JSON.stringify(plan), plan_source: utterance },
			})
			setCreatedId(created.id)
			// Call site owned by T2: emit the accept event once per created loop so
			// the success metric (distinct accepting workspaces) is measurable.
			trackLoopCreatedViaLanguage({ workspace_id: workspaceId, loop_id: created.id })
		} catch (err) {
			toast.error(
				err instanceof ApiError && err.code === 'FLOW_CAP_EXCEEDED'
					? t('flow.new.capExceeded')
					: err instanceof Error
						? err.message
						: t('flow.new.createFailed'),
			)
		} finally {
			setCreating(false)
		}
	}, [plan, creating, canWrite, createObject, workspaceId, utterance, t])

	// A sentence Maskin can't draw: it named no source it listens to and no end
	// it reports to, so there is nothing to wire between.
	const hasPlan = plan !== null && !reading && !readFailed
	const needsClarifying = hasPlan && plan.triggers.length === 0 && !plan.stopForOperator
	const showBlueprint = hasPlan && !needsClarifying
	const asking = plan === null && !reading && !readFailed

	// Move focus to the plan card heading the first time a plan appears.
	const hadBlueprint = useRef(false)
	useEffect(() => {
		if (showBlueprint && !hadBlueprint.current) {
			document.getElementById('flow-plan-title')?.focus()
		}
		hadBlueprint.current = showBlueprint
	}, [showBlueprint])

	// What Maskin actually did with the sentence. Derived from the plan, so it
	// never claims a step the parser didn't take. A step the sentence did not
	// contain is a dash, not a tick.
	const steps = useMemo(() => {
		if (!plan || reading || needsClarifying) return []
		const list: { text: string; done: boolean }[] = [{ text: t('flow.new.stepRead'), done: true }]
		list.push(
			plan.triggers.length > 0
				? { text: t('flow.new.stepStartFound'), done: true }
				: { text: t('flow.new.stepStartMissing'), done: false },
		)
		if (plan.agents.length > 0) {
			list.push({
				text: t('flow.new.stepAgent', { names: joinWithAnd(plan.agents.map((a) => a.name)) }),
				done: true,
			})
		}
		list.push(
			plan.stopForOperator
				? { text: t('flow.new.stepStopFound'), done: true }
				: { text: t('flow.new.stepStopMissing'), done: false },
		)
		return list
	}, [plan, reading, needsClarifying, t])

	const examples = (
		<div className="mt-2.5 flex flex-col gap-2" aria-label={t('flow.new.examplesAria')}>
			{EXAMPLE_SENTENCES.map((sentence) => (
				<button
					key={sentence}
					type="button"
					onClick={() => handleSendFromChip(sentence)}
					className="min-h-11 rounded-xl border border-border bg-card px-3.5 py-3 text-left text-sm leading-relaxed text-foreground transition-colors hover:border-border-strong hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{sentence}
				</button>
			))}
		</div>
	)

	return (
		<>
			{/* The page publishes its own crumb so "New flow" is visible in the header
			    at 375 wide: the route-derived breadcrumb is hidden below md. The compact
			    crumb bar has no room for a subtitle, so "Nothing created yet" is dropped. */}
			<PageHeader
				title={t('flow.new.title')}
				crumb={{
					parentLabel: t('flow.index.title'),
					parentTo: '/$workspaceId/loops',
					parentParams: { workspaceId },
					label: t('flow.new.title'),
				}}
			/>
			<div className="mx-auto flex w-full max-w-[1300px] flex-col gap-6 md:flex-row md:items-start md:gap-8 xl:gap-11">
				{/* Left — conversation */}
				<section
					aria-label={t('flow.new.describeAria')}
					className="flex min-w-0 flex-1 flex-col md:sticky md:top-0 md:basis-[340px] md:self-start"
				>
					{asking ? (
						<>
							<h1 className="text-2xl font-bold tracking-tight text-foreground md:text-[1.6875rem]">
								{t('flow.new.heading')}
							</h1>
							<p className="mt-3 max-w-prose text-sm leading-relaxed text-muted-foreground">
								{t('flow.new.intro')}
							</p>

							<div className="mt-5 flex flex-col overflow-hidden rounded-xl border border-border">
								{PRIMER.map((row) => (
									<div
										key={row.labelKey}
										className="flex flex-col gap-0.5 border-b border-border bg-muted px-3.5 py-3 last:border-b-0 sm:flex-row sm:items-baseline sm:gap-2.5"
									>
										<span className="w-[132px] shrink-0 text-xs font-semibold text-foreground">
											{t(row.labelKey)}
										</span>
										<span className="text-xs leading-relaxed text-muted-foreground">
											{t(row.bodyKey)}
										</span>
									</div>
								))}
							</div>

							<div className="mt-6 text-xs font-semibold text-muted-foreground">
								{t('flow.new.orStart')}
							</div>
							{examples}
						</>
					) : null}

					{thread.length > 0 && (
						<div className="mt-5 flex flex-col gap-3">
							{thread.map((item, i) => (
								<div
									// biome-ignore lint/suspicious/noArrayIndexKey: append-only transcript, order is stable
									key={i}
									className={cn(
										'flex flex-col gap-1',
										item.role === 'user' ? 'items-end' : 'items-start',
									)}
								>
									{item.role === 'user' ? (
										<>
											<div className="max-w-[90%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm leading-relaxed text-primary-foreground">
												{item.content}
											</div>
											<span className="text-xs text-muted-foreground">{t('flow.new.you')}</span>
										</>
									) : (
										<div className="flex gap-2.5">
											<span
												aria-hidden
												className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-primary text-[11px] text-primary-foreground"
											>
												✦
											</span>
											<p className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
												{t('flow.new.drafted')}
											</p>
										</div>
									)}
								</div>
							))}
						</div>
					)}

					{reading && (
						<ul
							aria-label={t('flow.new.doingAria')}
							className="mt-4 flex flex-col gap-2 border-l-2 border-border pl-3.5"
						>
							<li
								aria-live="polite"
								className="flex items-baseline gap-2.5 text-[12.5px] leading-snug text-muted-foreground"
							>
								<span
									aria-hidden
									className="size-[7px] shrink-0 animate-pulse rounded-full bg-muted-foreground motion-reduce:animate-none"
								/>
								{t('flow.new.reading')}
							</li>
						</ul>
					)}

					{needsClarifying && (
						<>
							<div className="mt-4 flex flex-wrap gap-2" aria-label={t('flow.new.fillAria')}>
								{FILL_IN_CHIPS.map((chip) => (
									<Button
										key={chip.clause}
										size="sm"
										variant="outline"
										className="rounded-full border-foreground max-md:min-h-11"
										onClick={() => extendUtterance(chip.clause)}
									>
										{t(chip.labelKey)}
									</Button>
								))}
							</div>
							<div className="mt-5 text-xs font-semibold text-muted-foreground">
								{t('flow.new.orStart')}
							</div>
							{examples}
						</>
					)}

					{steps.length > 0 && (
						<ul
							aria-label={t('flow.new.didAria')}
							className="mt-4 flex flex-col gap-2 border-l-2 border-border pl-3.5"
						>
							{steps.map((step) => (
								<li
									key={step.text}
									className="flex items-baseline gap-2.5 text-[12.5px] leading-snug text-muted-foreground"
								>
									<span
										aria-hidden
										className={cn('shrink-0 text-[11px]', step.done && 'text-success')}
									>
										{step.done ? '✓' : '–'}
									</span>
									{step.text}
								</li>
							))}
						</ul>
					)}

					{showBlueprint && !createdId && (
						<div className="mt-4 flex flex-wrap gap-2" aria-label={t('flow.new.refineAria')}>
							{REFINE_CHIPS.map((chip) => (
								<Button
									key={chip.clause}
									size="sm"
									variant="outline"
									className="rounded-full max-md:min-h-11"
									onClick={() => extendUtterance(chip.clause)}
								>
									{t(chip.labelKey)}
								</Button>
							))}
						</div>
					)}

					{/* Phone: once a plan exists the composer folds behind this button. */}
					{showBlueprint && !editingSentence && !createdId && (
						<Button
							type="button"
							variant="outline"
							className="mt-4 min-h-11 md:hidden"
							onClick={() => setEditingSentence(true)}
							disabled={!!createdId}
						>
							{t('flow.new.changeSentence')}
						</Button>
					)}

					<div className={cn('mt-5', showBlueprint && !editingSentence && 'max-md:hidden')}>
						<Composer
							workspaceId={workspaceId}
							onSend={handleSend}
							disabled={!!createdId}
							pending={reading}
							surface="pulse-bar"
							// The example is read by the English flow parser, so it stays in English.
							placeholder="e.g. Notify me weekly with a summary of customer feedback…"
							selection={EMPTY_CHAT_SELECTION}
							onRemoveAgent={() => {}}
							onRemoveObject={() => {}}
							onRemoveNotification={() => {}}
							onRemoveFile={() => {}}
							textareaLabel={t('flow.new.describeAria')}
						/>
						<p className="mt-2 text-[11px] text-muted-foreground">{t('flow.new.hint')}</p>
					</div>
				</section>

				{/* Right — proposed flow / empty state */}
				<section
					aria-label={t('flow.new.proposedAria')}
					className="flex min-w-0 flex-1 flex-col md:basis-[430px] md:grow-[1.1]"
				>
					{reading ? (
						<div
							aria-busy="true"
							aria-label={t('flow.new.reading')}
							className="flex flex-col gap-2 rounded-2xl border border-dashed border-border bg-muted p-6"
						>
							<div className="h-12 animate-pulse rounded-lg bg-background motion-reduce:animate-none" />
							<div className="h-16 animate-pulse rounded-lg bg-background motion-reduce:animate-none" />
							<div className="h-16 animate-pulse rounded-lg bg-background/70 motion-reduce:animate-none" />
						</div>
					) : readFailed ? (
						<div
							role="alert"
							className="flex max-w-[46ch] flex-col gap-3 rounded-2xl border border-border bg-card px-5 py-5"
						>
							<div className="flex items-center gap-2">
								<AlertCircle size={16} className="shrink-0 text-destructive" aria-hidden />
								<h3 className="text-base font-semibold tracking-tight text-foreground">
									{t('flow.new.cannotRead')}
								</h3>
							</div>
							<p className="text-sm leading-relaxed text-muted-foreground">
								{t('flow.new.cannotReadHint')}
							</p>
							<div>
								<Button size="sm" className="max-md:min-h-11" onClick={retryRead}>
									{t('shared:action.retry')}
								</Button>
							</div>
						</div>
					) : showBlueprint && plan ? (
						<>
							<FlowLimitNotice workspaceId={workspaceId} />
							<LoopPlanCard
								plan={plan}
								workspaceId={workspaceId}
								onCreate={() => void handleCreate()}
								onStartOver={resetAll}
								creating={creating}
								created={!!createdId}
								createdId={createdId}
							/>
						</>
					) : needsClarifying ? (
						<div
							aria-label={t('flow.new.notEnough')}
							className="max-w-[46ch] rounded-2xl border border-dashed border-border bg-muted px-5 py-6"
						>
							<h3 className="text-sm font-semibold text-foreground">{t('flow.new.notEnough')}</h3>
							<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
								{t('flow.new.notEnoughHint')}
							</p>
						</div>
					) : (
						<div
							aria-label={t('flow.new.emptyAria')}
							className="flex flex-col gap-3.5 rounded-2xl border border-dashed border-border bg-muted p-6"
						>
							<p className="max-w-prose text-xs leading-relaxed text-muted-foreground">
								{t('flow.new.emptyHint')}
							</p>
							<div className="flex flex-col gap-2" aria-hidden>
								<div className="h-12 rounded-lg bg-background" />
								<div className="h-16 rounded-lg bg-background" />
								<div className="h-16 rounded-lg bg-background/70" />
								<div className="h-12 rounded-lg border border-border bg-background" />
							</div>
						</div>
					)}
				</section>
			</div>
		</>
	)
}
