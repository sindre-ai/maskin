import { useState } from 'react'
import type {
	MandatGrant,
	MandatLimit,
	MandatSnapshot,
	MandatStrings,
	MandatThing,
	MandatTool,
	Rung,
} from './types'

type T = (key: string, vars?: Record<string, string>) => string

const alone = (rung: Rung): boolean => rung === 'tell' || rung === 'do'

function zoneOf(rung: Rung): 'alone' | 'ask' | 'none' {
	if (alone(rung)) return 'alone'
	if (rung === 'ask' || rung === 'check') return 'ask'
	return 'none'
}

/** A tool's own name read aloud: underscores become spaces, the first letter is a capital. */
function plainName(name: string): string {
	const bare = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name
	const spaced = bare.replace(/[_-]+/g, ' ').trim()
	return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

const byName = (a: { name: string }, b: { name: string }): number =>
	a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })

/** The rung of one tool: its group's rung when the host holds one, else the thing's rung. */
export function rungOfTool(grant: MandatGrant, tool: MandatTool): Rung {
	return (tool.group ? grant.groupRungs?.[tool.group] : undefined) ?? grant.rung
}

interface ToolsTabProps {
	data: MandatSnapshot
	agentId: string
	agentName: string
	t: T
	onOpen: (thing: MandatThing) => void
}

/** The Tools tab: every connected tool, with the rung the picked agent has on it. */
export function ToolsTab({ data, agentId, agentName, t, onOpen }: ToolsTabProps) {
	const grantOf = new Map<string, MandatGrant>()
	for (const g of data.grants) if (g.agent === agentId) grantOf.set(g.thing, g)
	const things = [...data.things].sort(byName)

	if (things.length === 0) {
		return (
			<div>
				<p className="mandat-empty">{t('tools.empty')}</p>
			</div>
		)
	}
	return (
		<div>
			<p className="mandat-summary">{t('tools.count', { count: String(things.length) })}</p>
			<ul className="mandat-things">
				{things.map((th) => {
					const grant = grantOf.get(th.id)
					const count = th.tools?.length ?? 0
					return (
						<li key={th.id} className="mandat-thing">
							<div className="mandat-thing-main">
								<span className="mandat-thing-name">{th.name}</span>
								<span className="mandat-thing-note">
									{count === 0
										? t('tools.noneListed')
										: t(count === 1 ? 'tools.line.one' : 'tools.line', { count: String(count) })}
								</span>
								{th.trust ? (
									<span className="mandat-pill" data-trust={th.trust.state}>
										{th.trust.label}
									</span>
								) : null}
								{(th.changedTools?.length ?? 0) > 0 ? (
									<span className="mandat-thing-note" data-changed="">
										{t('changed.line')}
									</span>
								) : null}
							</div>
							{grant ? (
								<span className="mandat-pill" data-zone={zoneOf(grant.rung)}>
									{t(`rung.${grant.rung}`)}
								</span>
							) : (
								<span className="mandat-thing-note">{t('tools.noRow', { agent: agentName })}</span>
							)}
							<button
								type="button"
								className="mandat-button"
								aria-label={t('a11y.openTool', { thing: th.name })}
								onClick={() => onOpen(th)}
							>
								{t('action.open')}
							</button>
						</li>
					)
				})}
			</ul>
		</div>
	)
}

interface ToolPageProps {
	thing: MandatThing
	grant: MandatGrant | undefined
	agentName: string
	t: T
	onBack: () => void
	onChange: () => void
	/** Approves the changed definitions. Missing: the line shows without the action. */
	onApprove?: () => Promise<void>
	/** A person trusts the tool server as it is now. Missing: no Trust action. */
	onTrust?: () => Promise<void>
	/** Flags the changed or new tools (or the whole server). Missing: no Flag action. */
	onFlag?: () => Promise<void>
	/** Lifts a flag. A person only, after a confirm that names the risk. Missing: no action. */
	onLiftFlag?: () => Promise<void>
	canEdit: boolean
}

function limitLine(l: MandatLimit, t: T): string {
	const parts: string[] = [t(`rung.${l.rung}`)]
	if (l.audience) parts.push(t(`limit.audience.${l.audience}`))
	if (l.initiator) parts.push(t(`limit.initiator.${l.initiator}`))
	if (l.maxAmount !== null) parts.push(t('limit.maxAmount', { amount: String(l.maxAmount) }))
	if (l.maxPerDay !== null) parts.push(t('limit.maxPerDay', { count: String(l.maxPerDay) }))
	if (l.actionTypes && l.actionTypes.length > 0) {
		parts.push(
			t('limit.actionTypes', { types: l.actionTypes.map((x) => t(`actionType.${x}`)).join(', ') }),
		)
	}
	return parts.join(' · ')
}

/** One tool: what each of its tools does, its tag, the rung the agent has on it, scope and caps. */
export function ToolPage({
	thing,
	grant,
	agentName,
	t,
	onBack,
	onChange,
	onApprove,
	onTrust,
	onFlag,
	onLiftFlag,
	canEdit,
}: ToolPageProps) {
	const [approving, setApproving] = useState(false)
	const [trusting, setTrusting] = useState(false)
	const trust = thing.trust
	const changed = [...new Set([...(thing.changedTools ?? []), ...(trust?.newTools ?? [])])].sort(
		(a, b) => a.localeCompare(b),
	)
	const run = async (action: () => Promise<void>) => {
		setTrusting(true)
		try {
			await action()
		} finally {
			setTrusting(false)
		}
	}
	const tools = [...(thing.tools ?? [])].sort(byName)
	const groupLabel = new Map((thing.groups ?? []).map((g) => [g.key, g.label]))
	return (
		<div className="mandat-toolpage">
			<button type="button" className="mandat-button" onClick={onBack}>
				{t('toolpage.back')}
			</button>
			<h3 className="mandat-subtitle">{thing.name}</h3>
			{grant ? (
				<div className="mandat-toolpage-rung">
					<span className="mandat-pill" data-zone={zoneOf(grant.rung)}>
						{t(`rung.${grant.rung}`)}
					</span>
					<span className="mandat-thing-note">{t(`line.${grant.rung}`)}</span>
					<button
						type="button"
						className="mandat-button"
						disabled={!canEdit}
						title={canEdit ? undefined : t('readonly')}
						aria-label={t('a11y.change', { thing: thing.name, agent: agentName })}
						onClick={onChange}
					>
						{t('action.change')}
					</button>
				</div>
			) : (
				<p className="mandat-hint">{t('tools.noRow', { agent: agentName })}</p>
			)}

			{trust ? (
				<section className="mandat-trust" aria-label={t('trust.title')}>
					<h4 className="mandat-subtitle">{t('trust.title')}</h4>
					<span className="mandat-pill" data-trust={trust.state}>
						{trust.label}
					</span>
					<p className="mandat-thing-note">
						{trust.trustedBy || trust.trustedAt
							? t('trust.by', {
									name: trust.trustedBy ?? t('trust.aPerson'),
									date: trust.trustedAt ? new Date(trust.trustedAt).toLocaleDateString() : '',
								})
							: t('trust.nobody')}
					</p>
					{trust.declared ? <p className="mandat-thing-note">{t('trust.declared')}</p> : null}
					{trust.unpinned ? <p className="mandat-thing-note">{t('trust.unpinned')}</p> : null}
					{trust.flaggedTools.length > 0 ? (
						<p className="mandat-thing-note">
							{t('trust.flagged', { names: trust.flaggedTools.map(plainName).join(', ') })}
						</p>
					) : null}
					<div className="mandat-toolpage-rung">
						{onTrust && trust.state === 'unknown' && !trust.unpinned ? (
							<button
								type="button"
								className="mandat-button"
								disabled={!canEdit || trusting}
								title={canEdit ? undefined : t('readonly')}
								onClick={() => run(onTrust)}
							>
								{t('trust.action')}
							</button>
						) : null}
						{onFlag && trust.state !== 'flagged' && trust.state !== 'unknown' ? (
							<button
								type="button"
								className="mandat-button"
								disabled={!canEdit || trusting}
								title={canEdit ? undefined : t('readonly')}
								onClick={() => run(onFlag)}
							>
								{t('trust.flag')}
							</button>
						) : null}
						{onLiftFlag && trust.state === 'flagged' ? (
							<button
								type="button"
								className="mandat-button"
								disabled={!canEdit || trusting}
								title={canEdit ? undefined : t('readonly')}
								onClick={() => {
									if (window.confirm(t('trust.liftConfirm'))) void run(onLiftFlag)
								}}
							>
								{t('trust.lift')}
							</button>
						) : null}
					</div>
				</section>
			) : null}

			{changed.length > 0 ? (
				<section className="mandat-changed" aria-label={t('changed.line')}>
					<output className="mandat-hint">{t('changed.line')}</output>
					<p className="mandat-thing-note">
						{t('changed.names', { names: changed.map(plainName).join(', ') })}
					</p>
					<p className="mandat-thing-note">{t('changed.keep')}</p>
					{onApprove ? (
						<button
							type="button"
							className="mandat-button"
							disabled={!canEdit || approving}
							title={canEdit ? undefined : t('readonly')}
							onClick={async () => {
								setApproving(true)
								try {
									await onApprove()
								} finally {
									setApproving(false)
								}
							}}
						>
							{t('changed.approve')}
						</button>
					) : null}
				</section>
			) : null}

			<section aria-label={t('toolpage.limits')}>
				<h4 className="mandat-subtitle">{t('toolpage.limits')}</h4>
				{grant && (grant.limits?.length ?? 0) > 0 ? (
					<ul className="mandat-limits">
						{(grant.limits ?? []).map((l, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a rule has no id here and the list is read only
							<li key={i}>{limitLine(l, t)}</li>
						))}
					</ul>
				) : (
					<p className="mandat-hint">{t('toolpage.noLimits')}</p>
				)}
			</section>

			<section aria-label={t('toolpage.tools')}>
				<h4 className="mandat-subtitle">{t('toolpage.tools')}</h4>
				{tools.length === 0 ? (
					<p className="mandat-hint">{t('toolpage.noTools')}</p>
				) : (
					<ul className="mandat-things">
						{tools.map((tool) => {
							const rung = grant ? rungOfTool(grant, tool) : null
							const area = tool.group ? groupLabel.get(tool.group) : undefined
							return (
								<li key={tool.name} className="mandat-thing">
									<div className="mandat-thing-main">
										<span className="mandat-thing-name">{plainName(tool.name)}</span>
										<span className="mandat-thing-note">
											{t(`tag.${tool.tag}`)}
											{area ? ` · ${area}` : ''}
										</span>
									</div>
									{rung ? (
										<span className="mandat-pill" data-zone={zoneOf(rung)}>
											{t(`rung.${rung}`)}
										</span>
									) : null}
								</li>
							)
						})}
					</ul>
				)}
			</section>
		</div>
	)
}
