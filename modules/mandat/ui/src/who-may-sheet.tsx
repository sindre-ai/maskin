import { useEffect, useId, useRef, useState } from 'react'
import { text } from './strings'
import type {
	Audience,
	Initiator,
	MandatStrings,
	RuleChange,
	RuleRemoval,
	RungAnswer,
	Tier,
	WhoMayCapability,
	WhoMayData,
	WhoMayRule,
} from './types'

export interface WhoMaySheetProps {
	data: WhoMayData
	strings: MandatStrings
	/** The host saves the rule and answers. Until it answers the sheet shows pending. */
	onSaveRule: (change: RuleChange) => Promise<RungAnswer>
	onRemoveRule: (removal: RuleRemoval) => Promise<RungAnswer>
	onClose: () => void
}

const AUDIENCES: Audience[] = [
	'internal',
	'existing_thread',
	'warm_contact',
	'first_contact',
	'public',
]
const INITIATORS: Initiator[] = ['person', 'routine', 'agent', 'unknown']

/** The action types a rule can be limited to, in the words of the tool names they come from. */
const ACTION_TYPES = ['create', 'update', 'send', 'post', 'delete', 'remove'] as const
const ANY = ''

/** An open editor: a rule being changed, or a new one on this capability. */
interface Draft {
	kind: string
	rule: WhoMayRule | null
}

/**
 * The Who may sheet for one thing: every rule that narrows what an agent may do with it, each in
 * one sentence, with the scope (agent or every agent, audience, who started the run) and the caps.
 * Open a rule to change it. The module reads nothing itself: the host supplies the data, the
 * words, and the answer to each save.
 */
export function WhoMaySheet({
	data,
	strings,
	onSaveRule,
	onRemoveRule,
	onClose,
}: WhoMaySheetProps) {
	const t = (key: string, vars?: Record<string, string>) => text(strings, key, vars)
	const ref = useRef<HTMLDialogElement>(null)
	const [draft, setDraft] = useState<Draft | null>(null)
	const [failed, setFailed] = useState(false)
	const [pending, setPending] = useState(false)

	useEffect(() => {
		const dialog = ref.current
		if (dialog && !dialog.open) dialog.showModal()
	}, [])

	const run = async (action: () => Promise<RungAnswer>): Promise<boolean> => {
		setPending(true)
		setFailed(false)
		try {
			const answer = await action()
			if (!answer.ok) setFailed(true)
			return answer.ok
		} catch {
			setFailed(true)
			return false
		} finally {
			setPending(false)
		}
	}

	return (
		<dialog
			ref={ref}
			className="mandat-sheet mandat-whomay"
			aria-label={t('a11y.whoMay', { thing: data.thing.name })}
			onClose={onClose}
		>
			<h3 className="mandat-subtitle">{t('whomay.title', { thing: data.thing.name })}</h3>
			<p className="mandat-hint">{t('whomay.intro')}</p>
			{!data.canEdit ? <p className="mandat-hint">{t('readonly')}</p> : null}

			{data.capabilities.map((cap) => (
				<section key={cap.kind} className="mandat-whomay-cap" aria-label={cap.label}>
					<h4 className="mandat-subtitle">{cap.label}</h4>
					{cap.rules.length === 0 ? (
						<p className="mandat-hint">{t('whomay.none')}</p>
					) : (
						<ul className="mandat-things">
							{cap.rules.map((rule) => (
								<li key={rule.id} className="mandat-thing">
									<div className="mandat-thing-main">
										<span className="mandat-thing-name">{rule.sentence}</span>
									</div>
									{cap.editable ? (
										<>
											<button
												type="button"
												className="mandat-button"
												disabled={pending}
												onClick={() => setDraft({ kind: cap.kind, rule })}
											>
												{t('action.change')}
											</button>
											<button
												type="button"
												className="mandat-button"
												disabled={pending}
												onClick={async () => {
													await run(() =>
														onRemoveRule({
															requestId: crypto.randomUUID(),
															id: rule.id,
															kind: cap.kind,
															via: 'who_may',
														}),
													)
												}}
											>
												{t('action.remove')}
											</button>
										</>
									) : null}
								</li>
							))}
						</ul>
					)}
					{!cap.editable && data.canEdit ? (
						<p className="mandat-hint">{t('whomay.moved')}</p>
					) : null}
					{cap.editable ? (
						<button
							type="button"
							className="mandat-button"
							disabled={pending}
							onClick={() => setDraft({ kind: cap.kind, rule: null })}
						>
							{t('whomay.add')}
						</button>
					) : null}
					{draft && draft.kind === cap.kind ? (
						<RuleEditor
							key={draft.rule?.id ?? 'new'}
							cap={cap}
							rule={draft.rule}
							agents={data.agents}
							t={t}
							pending={pending}
							onCancel={() => setDraft(null)}
							onSave={async (change) => {
								if (await run(() => onSaveRule(change))) setDraft(null)
							}}
						/>
					) : null}
				</section>
			))}

			{failed ? (
				<p className="mandat-error" role="alert">
					{t('error.save')}
				</p>
			) : null}
			<div className="mandat-sheet-actions">
				<button type="button" className="mandat-button" onClick={() => ref.current?.close()}>
					{t('action.close')}
				</button>
			</div>
		</dialog>
	)
}

interface EditorProps {
	cap: WhoMayCapability
	rule: WhoMayRule | null
	agents: WhoMayData['agents']
	t: (key: string, vars?: Record<string, string>) => string
	pending: boolean
	onCancel: () => void
	onSave: (change: RuleChange) => Promise<void>
}

const toNumber = (raw: string): number | null => {
	const n = Number(raw)
	return raw.trim() !== '' && Number.isFinite(n) && n > 0 ? n : null
}

function RuleEditor({ cap, rule, agents, t, pending, onCancel, onSave }: EditorProps) {
	const id = useId()
	const [agentId, setAgentId] = useState(rule?.agentId ?? ANY)
	const [tier, setTier] = useState<Tier>(rule?.tier ?? cap.tiers[0] ?? 'ask')
	const [audience, setAudience] = useState<string>(rule?.audience ?? ANY)
	const [initiator, setInitiator] = useState<string>(rule?.initiator ?? ANY)
	const [maxAmount, setMaxAmount] = useState(rule?.maxAmount != null ? String(rule.maxAmount) : '')
	const [maxPerDay, setMaxPerDay] = useState(rule?.maxPerDay != null ? String(rule.maxPerDay) : '')
	const [actionTypes, setActionTypes] = useState<string[]>(rule?.actionTypes ?? [])
	const toggleType = (x: string) =>
		setActionTypes((cur) => (cur.includes(x) ? cur.filter((y) => y !== x) : [...cur, x]))
	const amount = toNumber(maxAmount)
	const perDay = toNumber(maxPerDay)
	const invalid =
		(maxAmount.trim() !== '' && amount === null) ||
		(maxPerDay.trim() !== '' && (perDay === null || !Number.isInteger(perDay)))

	return (
		<fieldset className="mandat-editor" disabled={pending}>
			<legend className="mandat-hint">
				{rule ? t('whomay.editing') : t('whomay.adding', { kind: cap.label })}
			</legend>
			<label className="mandat-field" htmlFor={`${id}-agent`}>
				<span>{t('field.agent')}</span>
				<select id={`${id}-agent`} value={agentId} onChange={(e) => setAgentId(e.target.value)}>
					<option value={ANY}>{t('scope.everyAgent')}</option>
					{agents.map((a) => (
						<option key={a.id} value={a.id}>
							{a.name}
						</option>
					))}
				</select>
			</label>
			<label className="mandat-field" htmlFor={`${id}-tier`}>
				<span>{t('field.step')}</span>
				<select id={`${id}-tier`} value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
					{cap.tiers.map((x) => (
						<option key={x} value={x}>
							{t(`tier.${x}`)}
						</option>
					))}
				</select>
			</label>
			{cap.scopes.audience ? (
				<label className="mandat-field" htmlFor={`${id}-audience`}>
					<span>{t('field.audience')}</span>
					<select
						id={`${id}-audience`}
						value={audience}
						onChange={(e) => setAudience(e.target.value)}
					>
						<option value={ANY}>{t('scope.anyAudience')}</option>
						{AUDIENCES.map((x) => (
							<option key={x} value={x}>
								{t(`audience.${x}`)}
							</option>
						))}
					</select>
				</label>
			) : null}
			{cap.scopes.initiator ? (
				<label className="mandat-field" htmlFor={`${id}-initiator`}>
					<span>{t('field.initiator')}</span>
					<select
						id={`${id}-initiator`}
						value={initiator}
						onChange={(e) => setInitiator(e.target.value)}
					>
						<option value={ANY}>{t('scope.anyInitiator')}</option>
						{INITIATORS.map((x) => (
							<option key={x} value={x}>
								{t(`initiator.${x}`)}
							</option>
						))}
					</select>
				</label>
			) : null}
			<label className="mandat-field" htmlFor={`${id}-amount`}>
				<span>{t('field.maxAmount')}</span>
				<input
					id={`${id}-amount`}
					type="number"
					min="0"
					step="any"
					inputMode="decimal"
					value={maxAmount}
					onChange={(e) => setMaxAmount(e.target.value)}
				/>
			</label>
			<label className="mandat-field" htmlFor={`${id}-perday`}>
				<span>{t('field.maxPerDay')}</span>
				<input
					id={`${id}-perday`}
					type="number"
					min="1"
					step="1"
					inputMode="numeric"
					value={maxPerDay}
					onChange={(e) => setMaxPerDay(e.target.value)}
				/>
			</label>
			<fieldset className="mandat-field">
				<legend>{t('field.actionTypes')}</legend>
				{ACTION_TYPES.map((x) => (
					<label key={x} htmlFor={`${id}-type-${x}`}>
						<input
							id={`${id}-type-${x}`}
							type="checkbox"
							checked={actionTypes.includes(x)}
							onChange={() => toggleType(x)}
						/>{' '}
						{t(`actionType.${x}`)}
					</label>
				))}
			</fieldset>
			{invalid ? (
				<p className="mandat-error" role="alert">
					{t('error.caps')}
				</p>
			) : null}
			<div className="mandat-sheet-actions">
				<button type="button" className="mandat-button" onClick={onCancel}>
					{t('action.cancel')}
				</button>
				<button
					type="button"
					className="mandat-button mandat-primary"
					disabled={invalid}
					onClick={() =>
						onSave({
							requestId: crypto.randomUUID(),
							kind: cap.kind,
							agentId: agentId === ANY ? null : agentId,
							audience: audience === ANY ? null : (audience as Audience),
							initiator: initiator === ANY ? null : (initiator as Initiator),
							tier,
							maxAmount: amount,
							maxPerDay: perDay,
							actionTypes:
								actionTypes.length > 0 ? ACTION_TYPES.filter((x) => actionTypes.includes(x)) : null,
							replaces: rule?.id ?? null,
							via: 'who_may',
						})
					}
				>
					{t('action.save')}
				</button>
			</div>
		</fieldset>
	)
}
