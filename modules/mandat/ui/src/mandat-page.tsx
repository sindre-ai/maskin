import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ToolPage, ToolsTab } from './mandat-tools'
import type {
	MandatGrant,
	MandatSnapshot,
	MandatStrings,
	MandatThing,
	Rung,
	RungAnswer,
	RungChange,
} from './types'

export interface MandatPageProps {
	data: MandatSnapshot
	strings: MandatStrings
	/** The host saves the change and answers. Until it answers the control shows pending. */
	onRungChange: (change: RungChange) => Promise<RungAnswer>
	/** Which agent is open first. Defaults to the first agent. */
	initialAgent?: string
	/** Which tab is open first: the agents (default) or the tools. */
	initialTab?: 'agents' | 'tools'
	/** A tool open first on the Tools tab, by thing id. */
	initialTool?: string
}

const text = (strings: MandatStrings, key: string, vars: Record<string, string> = {}): string => {
	const raw = strings[key]
	if (raw === undefined) return key
	return raw.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? '')
}

const alone = (rung: Rung): boolean => rung === 'tell' || rung === 'do'

/** The page: pick an agent, see every thing it may use with its rung, change a rung. */
export function MandatPage({
	data,
	strings,
	onRungChange,
	initialAgent,
	initialTab = 'agents',
	initialTool,
}: MandatPageProps) {
	const t = (key: string, vars?: Record<string, string>) => text(strings, key, vars)
	const [agentId, setAgentId] = useState(initialAgent ?? data.agents[0]?.id ?? '')
	const [tab, setTab] = useState<'agents' | 'tools'>(initialTab)
	const [openTool, setOpenTool] = useState<string | null>(initialTool ?? null)
	const [editing, setEditing] = useState<MandatThing | null>(null)
	const [notice, setNotice] = useState('')
	const agent = data.agents.find((a) => a.id === agentId) ?? data.agents[0]
	const headingId = useId()

	const grantOf = useMemo(() => {
		const map = new Map<string, MandatGrant>()
		for (const g of data.grants) map.set(`${g.agent}:${g.thing}`, g)
		return map
	}, [data.grants])

	if (data.agents.length === 0 || !agent) {
		return (
			<div className="mandat" data-mandat="">
				<h2 className="mandat-title">{t('page.title')}</h2>
				<p className="mandat-empty">{t('state.empty')}</p>
			</div>
		)
	}

	// Only the things this agent has a grant for. Sorted A to Z by name.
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
					</button>
				))}
			</div>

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

			<output className="mandat-notice">{notice}</output>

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
