import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ToolPage, ToolsTab } from './mandat-tools'
import { text } from './strings'
import type {
	MandatGrant,
	MandatProtection,
	MandatSnapshot,
	MandatStepUp,
	MandatStrings,
	MandatThing,
	ProtectionChange,
	Rung,
	RungAnswer,
	RungChange,
} from './types'

export interface MandatPageProps {
	data: MandatSnapshot
	strings: MandatStrings
	/** The host saves the change and answers. Until it answers the control shows pending. */
	onRungChange: (change: RungChange) => Promise<RungAnswer>
	/**
	 * A person approves the changed tool definitions of one thing (by thing id). Missing: the page
	 * shows the changed line without the Approve action. It never changes a rung.
	 */
	onApproveToolChange?: (thing: string) => Promise<RungAnswer>
	/** A person trusts a tool server as it is now, flags it, or lifts a flag (by thing id). Missing: no action. */
	onTrustToolServer?: (thing: string) => Promise<RungAnswer>
	onFlagToolServer?: (thing: string) => Promise<RungAnswer>
	onLiftToolFlag?: (thing: string) => Promise<RungAnswer>
	/** Which agent is open first. Defaults to the first agent. */
	initialAgent?: string
	/** Which tab is open first: the agents (default) or the tools. */
	initialTab?: 'agents' | 'tools'
	/** A tool open first on the Tools tab, by thing id. */
	initialTool?: string
	/** When given, each thing gets a Who may button. The host draws the sheet (see WhoMaySheet). */
	onOpenWhoMay?: (thing: MandatThing) => void
	/** Stop one agent (its id) or the whole workspace (null). Left out: the page shows no Stop. */
	onStop?: (agent: string | null) => Promise<RungAnswer>
	/** Resume one agent or the whole workspace. Left out: the page shows no Resume. */
	onResume?: (agent: string | null) => Promise<RungAnswer>
	/** The switches of the new protections. Left out, the section is not drawn. */
	protections?: MandatProtection[]
	/** The host saves one flip and answers. */
	onProtectionChange?: (change: ProtectionChange) => Promise<RungAnswer>
	/** The host turns every protection that only counts on, and answers. */
	onTurnAllOn?: () => Promise<RungAnswer>
	/** The host's own block, drawn on the Agents tab above the agent list. */
	aboveAgents?: ReactNode
}

const alone = (rung: Rung): boolean => rung === 'tell' || rung === 'do'

/** The page: pick an agent, see every thing it may use with its rung, change a rung. */
export function MandatPage({
	data,
	strings,
	onRungChange,
	onApproveToolChange,
	onTrustToolServer,
	onFlagToolServer,
	onLiftToolFlag,
	initialAgent,
	initialTab = 'agents',
	initialTool,
	onOpenWhoMay,
	onStop,
	onResume,
	protections,
	onProtectionChange,
	onTurnAllOn,
	aboveAgents,
}: MandatPageProps) {
	const t = (key: string, vars?: Record<string, string>) => text(strings, key, vars)
	const [agentId, setAgentId] = useState(initialAgent ?? data.agents[0]?.id ?? '')
	const [tab, setTab] = useState<'agents' | 'tools'>(initialTab)
	const [openTool, setOpenTool] = useState<string | null>(initialTool ?? null)
	const [editing, setEditing] = useState<MandatThing | null>(null)
	const [notice, setNotice] = useState('')
	const [confirmResumeAll, setConfirmResumeAll] = useState(false)
	const [stopFailed, setStopFailed] = useState(false)
	const [stopPending, setStopPending] = useState(false)
	const [offerFailed, setOfferFailed] = useState<string | null>(null)
	const [offerPending, setOfferPending] = useState<string | null>(null)
	const agent = data.agents.find((a) => a.id === agentId) ?? data.agents[0]
	const headingId = useId()

	const grantOf = useMemo(() => {
		const map = new Map<string, MandatGrant>()
		for (const g of data.grants) map.set(`${g.agent}:${g.thing}`, g)
		return map
	}, [data.grants])

	// One action on a tool server's trust: the host answers, the page says what happened.
	const trustAction = (
		action: ((thing: string) => Promise<RungAnswer>) | undefined,
		thing: MandatThing,
		done: string,
	) =>
		action
			? async () => {
					const answer = await action(thing.id)
					setNotice(answer.ok ? t(done, { thing: thing.name }) : t('trust.error'))
				}
			: undefined

	if (data.agents.length === 0 || !agent) {
		return (
			<div className="mandat" data-mandat="">
				<h2 className="mandat-title">{t('page.title')}</h2>
				<p className="mandat-empty">{t('state.empty')}</p>
			</div>
		)
	}

	// Only the things this agent has a grant for. Sorted A to Z by name.
	const workspaceStop = data.stops?.find((s) => s.agent === null)
	const agentStop = data.stops?.find((s) => s.agent === agent.id)
	const stoppedIds = new Set((data.stops ?? []).flatMap((s) => (s.agent ? [s.agent] : [])))
	const stopsOn = Boolean(onStop && onResume && data.canEdit)

	// One press at a time. A failed press says so and changes nothing on screen.
	const press = async (
		action: ((agent: string | null) => Promise<RungAnswer>) | undefined,
		target: string | null,
	) => {
		if (!action) return
		setStopPending(true)
		setStopFailed(false)
		try {
			const answer = await action(target)
			if (!answer.ok) setStopFailed(true)
		} catch {
			setStopFailed(true)
		} finally {
			setStopPending(false)
		}
	}

	const rows = data.things
		.filter((th) => grantOf.has(`${agent.id}:${th.id}`))
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
	const openToolThing = openTool ? (data.things.find((th) => th.id === openTool) ?? null) : null
	const counts = { alone: 0, ask: 0, none: 0 }
	for (const th of rows) {
		const r = grantOf.get(`${agent.id}:${th.id}`)?.rung ?? 'off'
		if (alone(r)) counts.alone += 1
		else if (r === 'ask' || r === 'check') counts.ask += 1
		else counts.none += 1
	}

	// An offer shows only while the grant still sits on the rung it was worked out for.
	const offers: Array<{ offer: MandatStepUp; thing: MandatThing; from: Rung }> = []
	for (const offer of data.stepUps ?? []) {
		if (offer.agent !== agent.id) continue
		const th = rows.find((r) => r.id === offer.thing)
		const from = grantOf.get(`${agent.id}:${offer.thing}`)?.rung
		if (th && from && from !== offer.to) offers.push({ offer, thing: th, from })
	}

	return (
		<div className="mandat" data-mandat="" aria-labelledby={headingId}>
			<h2 id={headingId} className="mandat-title">
				{t('page.title')}
			</h2>
			<div className="mandat-agents" role="tablist" aria-label={t('page.sections')}>
				{(['agents', 'tools'] as const).map((id) => (
					<button
						key={id}
						type="button"
						role="tab"
						aria-selected={tab === id}
						className="mandat-agent"
						onClick={() => {
							setTab(id)
							setOpenTool(null)
						}}
					>
						{t(`tab.${id}`)}
					</button>
				))}
			</div>
			{tab === 'agents' ? aboveAgents : null}
			<div className="mandat-agents" role="tablist" aria-label={t('page.agents')}>
				{data.agents.map((a) => (
					<button
						key={a.id}
						type="button"
						role="tab"
						aria-selected={a.id === agent.id}
						className="mandat-agent"
						onClick={() => setAgentId(a.id)}
					>
						{a.name}
						{workspaceStop ? (
							<span className="mandat-stopped-tag">{t('stop.tag')}</span>
						) : stoppedIds.has(a.id) ? (
							<span className="mandat-stopped-tag">{t('pause.tag')}</span>
						) : null}
					</button>
				))}
			</div>

			{workspaceStop ? (
				<section className="mandat-stop" data-stop="workspace" aria-label={t('stop.allTitle')}>
					<output className="mandat-stop-line">
						{t('stop.allOn', { by: whoOf(workspaceStop.by, t), when: whenOf(workspaceStop.at) })}
					</output>
					<p className="mandat-hint">{t('stop.what')}</p>
					{stopsOn ? (
						<button
							type="button"
							className="mandat-button mandat-primary"
							disabled={stopPending}
							onClick={() => setConfirmResumeAll(true)}
						>
							{t('stop.resumeAll')}
						</button>
					) : null}
				</section>
			) : stopsOn ? (
				<>
					<div className="mandat-stop-bar">
						{agentStop ? null : (
							<button
								type="button"
								className="mandat-button mandat-danger"
								disabled={stopPending}
								onClick={() => press(onStop, agent.id)}
							>
								{t('pause.agent', { agent: agent.name })}
							</button>
						)}
						<button
							type="button"
							className="mandat-button mandat-danger"
							disabled={stopPending}
							onClick={() => press(onStop, null)}
						>
							{t('stop.all')}
						</button>
					</div>
					{agentStop ? null : <p className="mandat-hint">{t('pause.holds')}</p>}
				</>
			) : null}

			{agentStop && !workspaceStop ? (
				<section
					className="mandat-stop"
					data-stop="agent"
					aria-label={t('pause.agentTitle', { agent: agent.name })}
				>
					<output className="mandat-stop-line">
						{agentStop.reason
							? t('pause.agentReason', {
									agent: agent.name,
									reason: agentStop.reason,
									when: whenOf(agentStop.at),
								})
							: t('pause.agentOn', {
									agent: agent.name,
									by: whoOf(agentStop.by, t),
									when: whenOf(agentStop.at),
								})}
					</output>
					<p className="mandat-hint">{t('pause.holds')}</p>
					<p className="mandat-hint">{t('stop.resumeRungs')}</p>
					{stopsOn ? (
						<button
							type="button"
							className="mandat-button mandat-primary"
							disabled={stopPending}
							onClick={() => press(onResume, agent.id)}
						>
							{t('pause.resume', { agent: agent.name })}
						</button>
					) : null}
				</section>
			) : null}

			{agentStop && workspaceStop ? (
				<p className="mandat-hint">{t('stop.agentAlso', { agent: agent.name })}</p>
			) : null}

			{stopFailed ? (
				<p className="mandat-error" role="alert">
					{t('stop.error')}
				</p>
			) : null}

			{tab === 'tools' ? (
				openToolThing ? (
					<ToolPage
						thing={openToolThing}
						grant={grantOf.get(`${agent.id}:${openToolThing.id}`)}
						agentName={agent.name}
						t={t}
						canEdit={data.canEdit}
						onBack={() => setOpenTool(null)}
						onChange={() => setEditing(openToolThing)}
						onApprove={
							onApproveToolChange
								? async () => {
										const answer = await onApproveToolChange(openToolThing.id)
										setNotice(
											answer.ok
												? t('changed.approved', { thing: openToolThing.name })
												: t('changed.error'),
										)
									}
								: undefined
						}
						onTrust={trustAction(onTrustToolServer, openToolThing, 'trust.done')}
						onFlag={trustAction(onFlagToolServer, openToolThing, 'trust.flagDone')}
						onLiftFlag={trustAction(onLiftToolFlag, openToolThing, 'trust.liftDone')}
					/>
				) : (
					<ToolsTab
						data={data}
						agentId={agent.id}
						agentName={agent.name}
						t={t}
						onOpen={(th) => setOpenTool(th.id)}
					/>
				)
			) : (
				<>
					{offers.length > 0 ? (
						<ul className="mandat-offers" aria-label={t('stepup.title')}>
							{offers.map(({ offer, thing: th, from }) => {
								const key = `${offer.agent}:${offer.thing}`
								return (
									<li key={key} className="mandat-offer">
										<h3 className="mandat-subtitle">
											{t('stepup.heading', { thing: th.name, agent: agent.name })}
										</h3>
										<p className="mandat-offer-line">
											{t('stepup.clean', { n: String(offer.clean) })}
										</p>
										{offer.checkerAgreed === null ? null : (
											<p className="mandat-offer-line">
												{t('stepup.checker', { n: String(offer.checkerAgreed) })}
											</p>
										)}
										<p className="mandat-offer-line">
											{t('stepup.bound', { percent: String(offer.boundPercent) })}
										</p>
										{offerFailed === key ? (
											<p className="mandat-error" role="alert">
												{t('error.save')}
											</p>
										) : null}
										<div className="mandat-sheet-actions">
											<button
												type="button"
												className="mandat-button mandat-primary"
												disabled={!data.canEdit || offerPending === key}
												title={data.canEdit ? undefined : t('readonly')}
												onClick={async () => {
													setOfferPending(key)
													setOfferFailed(null)
													try {
														const answer = await onRungChange({
															requestId: crypto.randomUUID(),
															agent: agent.id,
															thing: th.id,
															from,
															to: offer.to,
															via: 'card',
														})
														if (answer.ok) {
															setNotice(
																t('toast.saved', { thing: th.name, rung: t(`rung.${offer.to}`) }),
															)
														} else setOfferFailed(key)
													} catch {
														setOfferFailed(key)
													} finally {
														setOfferPending(null)
													}
												}}
											>
												{t('stepup.accept', { rung: t(`rung.${offer.to}`) })}
											</button>
										</div>
									</li>
								)
							})}
						</ul>
					) : null}

					<p className="mandat-summary" aria-live="polite">
						{t('page.summary', {
							alone: String(counts.alone),
							ask: String(counts.ask),
							none: String(counts.none),
						})}
					</p>

					{rows.length === 0 ? (
						<p className="mandat-empty">{t('state.noThings', { agent: agent.name })}</p>
					) : (
						<ul className="mandat-things">
							{rows.map((th) => {
								const g = grantOf.get(`${agent.id}:${th.id}`)
								const rung = g?.rung ?? 'off'
								return (
									<li key={th.id} className="mandat-thing">
										<div className="mandat-thing-main">
											<span className="mandat-thing-name">{th.name}</span>
											{th.hasGroupLevels ? (
												<span className="mandat-thing-note">{t('thing.groupLevels')}</span>
											) : null}
											{g && g.narrowedBy > 0 ? (
												<span className="mandat-thing-note">
													{t('thing.narrowed', { count: String(g.narrowedBy) })}
												</span>
											) : null}
										</div>
										<span className="mandat-pill" data-zone={zoneOf(rung)}>
											{t(`rung.${rung}`)}
										</span>
										<button
											type="button"
											className="mandat-button"
											disabled={!data.canEdit}
											title={data.canEdit ? undefined : t('readonly')}
											aria-label={t('a11y.change', { thing: th.name, agent: agent.name })}
											onClick={() => setEditing(th)}
										>
											{t('action.change')}
										</button>
										{onOpenWhoMay ? (
											<button
												type="button"
												className="mandat-button"
												aria-label={t('a11y.whoMay', { thing: th.name })}
												onClick={() => onOpenWhoMay(th)}
											>
												{t('action.whoMay')}
											</button>
										) : null}
									</li>
								)
							})}
						</ul>
					)}

					<section className="mandat-floors" aria-label={t('floors.title')}>
						<h3 className="mandat-subtitle">{t('floors.title')}</h3>
						<p className="mandat-hint">{t('floors.why')}</p>
						<ul className="mandat-floor-list">
							{data.floors.map((f) => (
								<li key={f.id}>{f.name}</li>
							))}
						</ul>
					</section>
				</>
			)}

			{protections && protections.length > 0 && onProtectionChange && onTurnAllOn ? (
				<ProtectionSwitches
					protections={protections}
					canEdit={data.canEdit}
					t={t}
					onChange={onProtectionChange}
					onTurnAllOn={onTurnAllOn}
				/>
			) : null}

			<output className="mandat-notice">{notice}</output>

			{confirmResumeAll ? (
				<ConfirmSheet
					title={t('stop.confirmTitle')}
					body={t('stop.confirmBody')}
					confirm={t('stop.resumeAll')}
					cancel={t('action.cancel')}
					onClose={() => setConfirmResumeAll(false)}
					onConfirm={async () => {
						setConfirmResumeAll(false)
						await press(onResume, null)
					}}
				/>
			) : null}

			{editing ? (
				<RungSheet
					key={editing.id}
					agentName={agent.name}
					thing={editing}
					from={grantOf.get(`${agent.id}:${editing.id}`)?.rung ?? 'off'}
					t={t}
					onClose={() => setEditing(null)}
					onSave={async (to, from) => {
						const answer = await onRungChange({
							requestId: crypto.randomUUID(),
							agent: agent.id,
							thing: editing.id,
							from,
							to,
							via: 'sheet',
						})
						if (answer.ok) {
							setNotice(t('toast.saved', { thing: editing.name, rung: t(`rung.${to}`) }))
							setEditing(null)
						}
						return answer
					}}
				/>
			) : null}
		</div>
	)
}

const whoOf = (by: string | null, t: (key: string) => string): string => by ?? t('stop.someone')

const whenOf = (iso: string): string => {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d)
}

interface ConfirmProps {
	title: string
	body: string
	confirm: string
	cancel: string
	onClose: () => void
	onConfirm: () => void | Promise<void>
}

/** A yes or no sheet: a modal dialog with a sentence and two buttons. */
function ConfirmSheet({ title, body, confirm, cancel, onClose, onConfirm }: ConfirmProps) {
	const ref = useRef<HTMLDialogElement>(null)
	useEffect(() => {
		const dialog = ref.current
		if (dialog && !dialog.open) dialog.showModal()
	}, [])
	return (
		<dialog ref={ref} className="mandat-sheet" aria-label={title} onClose={onClose}>
			<h3 className="mandat-subtitle">{title}</h3>
			<p className="mandat-sentence">{body}</p>
			<div className="mandat-sheet-actions">
				<button type="button" className="mandat-button" onClick={() => ref.current?.close()}>
					{cancel}
				</button>
				<button type="button" className="mandat-button mandat-primary" onClick={() => onConfirm()}>
					{confirm}
				</button>
			</div>
		</dialog>
	)
}

function zoneOf(rung: Rung): 'alone' | 'ask' | 'none' {
	if (alone(rung)) return 'alone'
	if (rung === 'ask' || rung === 'check') return 'ask'
	return 'none'
}

interface SheetProps {
	agentName: string
	thing: MandatThing
	from: Rung
	t: (key: string, vars?: Record<string, string>) => string
	onClose: () => void
	onSave: (to: Rung, from: Rung) => Promise<RungAnswer>
}

/** The ladder sheet: a modal dialog with the rungs as a radio group and what changes, in a sentence. */
function RungSheet({ agentName, thing, from, t, onClose, onSave }: SheetProps) {
	const ref = useRef<HTMLDialogElement>(null)
	const [picked, setPicked] = useState<Rung>(from)
	const [pending, setPending] = useState(false)
	const [failed, setFailed] = useState(false)
	const name = useId()

	useEffect(() => {
		const dialog = ref.current
		if (dialog && !dialog.open) dialog.showModal()
	}, [])

	const save = async () => {
		setPending(true)
		setFailed(false)
		try {
			const answer = await onSave(picked, from)
			if (!answer.ok) setFailed(true)
		} catch {
			setFailed(true)
		} finally {
			setPending(false)
		}
	}

	return (
		<dialog
			ref={ref}
			className="mandat-sheet"
			aria-label={t('a11y.change', { thing: thing.name, agent: agentName })}
			onClose={onClose}
		>
			<h3 className="mandat-subtitle">{thing.name}</h3>
			<fieldset className="mandat-ladder">
				<legend className="mandat-hint">{t('sheet.legend', { agent: agentName })}</legend>
				{thing.only.map((r) => (
					<label key={r} className="mandat-rung" data-checked={picked === r}>
						<input
							type="radio"
							name={name}
							value={r}
							checked={picked === r}
							onChange={() => setPicked(r)}
						/>
						<span className="mandat-rung-word">{t(`rung.${r}`)}</span>
						<span className="mandat-rung-line">{t(`line.${r}`)}</span>
					</label>
				))}
			</fieldset>
			<output className="mandat-sentence">
				{picked === from
					? t('sheet.same')
					: `${t(`sentence.${picked}`, { agent: agentName, thing: thing.name })} ${t('sentence.sessions.new')}`}
			</output>
			{failed ? (
				<p className="mandat-error" role="alert">
					{t('error.save')}
				</p>
			) : null}
			<div className="mandat-sheet-actions">
				<button type="button" className="mandat-button" onClick={() => ref.current?.close()}>
					{t('action.cancel')}
				</button>
				<button
					type="button"
					className="mandat-button mandat-primary"
					disabled={pending || picked === from}
					onClick={save}
				>
					{t('action.save')}
				</button>
			</div>
		</dialog>
	)
}

interface SwitchesProps {
	protections: MandatProtection[]
	canEdit: boolean
	t: (key: string, vars?: Record<string, string>) => string
	onChange: (change: ProtectionChange) => Promise<RungAnswer>
	onTurnAllOn: () => Promise<RungAnswer>
}

/**
 * One switch for each new protection. Off means it only counts: the line under it says how many
 * calls it would have stopped in the last 30 days, so the cost is known before it goes on.
 */
function ProtectionSwitches({ protections, canEdit, t, onChange, onTurnAllOn }: SwitchesProps) {
	const [busy, setBusy] = useState<string | null>(null)
	const [failed, setFailed] = useState(false)
	const headingId = useId()
	const counting = protections.filter((p) => p.mode === 'shadow')

	const run = async (key: string, act: () => Promise<RungAnswer>) => {
		setBusy(key)
		setFailed(false)
		try {
			const answer = await act()
			if (!answer.ok) setFailed(true)
		} catch {
			setFailed(true)
		} finally {
			setBusy(null)
		}
	}

	return (
		<section className="mandat-protections" aria-labelledby={headingId}>
			<h3 id={headingId} className="mandat-subtitle">
				{t('protections.title')}
			</h3>
			<p className="mandat-hint">{t('protections.why')}</p>
			<ul className="mandat-protection-list">
				{protections.map((p) => {
					const on = p.mode === 'on'
					return (
						<li key={p.id} className="mandat-protection">
							<div className="mandat-thing-main">
								<span className="mandat-thing-name">{t(`protection.${p.id}.name`)}</span>
								<span className="mandat-thing-note">{t(`protection.${p.id}.line`)}</span>
								<span className="mandat-thing-note">
									{on
										? p.locked
											? t('protections.lockedOn')
											: t('protections.on')
										: t('protections.counting', { count: String(p.wouldHaveStopped) })}
								</span>
								{!on && p.decideByLabel ? (
									<span className="mandat-thing-note">
										{t('protections.decideBy', { date: p.decideByLabel })}
									</span>
								) : null}
							</div>
							<button
								type="button"
								role="switch"
								aria-checked={on}
								className="mandat-switch"
								data-on={on}
								disabled={!canEdit || busy !== null || (on && p.locked)}
								title={canEdit ? undefined : t('readonly')}
								aria-label={t('a11y.protection', { name: t(`protection.${p.id}.name`) })}
								onClick={() =>
									run(p.id, () => onChange({ protection: p.id, to: on ? 'shadow' : 'on' }))
								}
							>
								{on ? t('protections.stateOn') : t('protections.stateCounting')}
							</button>
						</li>
					)
				})}
			</ul>
			<button
				type="button"
				className="mandat-button"
				disabled={!canEdit || busy !== null || counting.length === 0}
				onClick={() => run('all', onTurnAllOn)}
			>
				{t('protections.turnAllOn')}
			</button>
			{failed ? (
				<p className="mandat-error" role="alert">
					{t('error.save')}
				</p>
			) : null}
		</section>
	)
}
