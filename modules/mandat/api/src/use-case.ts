import type { CapabilityGrantRung } from '@maskin/db/schema'
import type { MandateAudience, MandateInitiator } from '@maskin/shared'
import { GRANT_RUNGS, GRANT_RUNG_LABELS } from './grants'

/**
 * A use case: a ready-made job for an agent, carried as four parts that install and come off
 * together.
 *   1. the playbook: a link to a workspace skill (never a copy of it)
 *   2. the limits: the grants, with their caps
 *   3. a checklist the agent runs before it acts
 *   4. a done-when list: what good looks like, checked by Code, a Checker or You (the same three
 *      the cards show today)
 *
 * This file is the pure part. It reads no database and no clock. A use case holds no floor and no
 * way to name one: parseUseCase refuses every key it does not know, so installing one can never
 * raise or lift a floor. The floors stay in the host's decision and run last.
 */

export const USE_CASE_LIMITS = {
	keyMax: 64,
	nameMax: 80,
	grantsMax: 12,
	checklistMax: 10,
	doneWhenMax: 10,
	lineMax: 200,
} as const

/** Who checks a done-when line: code, an independent checker, or the person. */
export const DONE_WHEN_CHECKERS = ['code', 'checker', 'you'] as const
export type DoneWhenChecker = (typeof DONE_WHEN_CHECKERS)[number]

export const DONE_WHEN_CHECKER_LABELS: Record<DoneWhenChecker, string> = {
	code: 'Code',
	checker: 'Checker',
	you: 'You',
}

export interface UseCaseGrant {
	capability: string
	rung: CapabilityGrantRung
	/** Set any of these four and the grant is an exception to the agent's own (it only tightens). */
	audience?: MandateAudience | null
	initiator?: MandateInitiator | null
	maxAmount?: number | null
	maxPerDay?: number | null
}

export interface DoneWhenLine {
	line: string
	checkedBy: DoneWhenChecker
}

export interface UseCase {
	/** Stable id of the use case inside a workspace: it names the install and its grants' cause. */
	key: string
	name: string
	/** The workspace skill that is the playbook, by name. Linked, never copied. */
	skillName: string
	grants: UseCaseGrant[]
	checklist: string[]
	doneWhen: DoneWhenLine[]
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
// A row kind: email, slack_message, tool:gmail, status_change.
const CAPABILITY_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i
const AUDIENCES: readonly string[] = [
	'internal',
	'existing_thread',
	'warm_contact',
	'first_contact',
	'public',
]
const INITIATORS: readonly string[] = ['person', 'routine', 'agent', 'unknown']
const EXCEPTION_RUNGS: readonly CapabilityGrantRung[] = ['ask', 'check_then_do', 'do_and_tell']

const USE_CASE_KEYS = ['key', 'name', 'skillName', 'grants', 'checklist', 'doneWhen'] as const
const GRANT_KEYS = [
	'capability',
	'rung',
	'audience',
	'initiator',
	'maxAmount',
	'maxPerDay',
] as const
const DONE_WHEN_KEYS = ['line', 'checkedBy'] as const

export type UseCaseParse = { ok: true; useCase: UseCase } | { ok: false; error: string }

const isRecord = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === 'object' && !Array.isArray(v)

const unknownKey = (obj: Record<string, unknown>, allowed: readonly string[]) =>
	Object.keys(obj).find((k) => !allowed.includes(k))

function text(v: unknown, max: number): string | null {
	if (typeof v !== 'string') return null
	const t = v.trim()
	return t.length > 0 && t.length <= max ? t : null
}

/** An exception carries a scope or a cap. The agent's own grant carries none. */
export const grantNarrows = (g: UseCaseGrant): boolean =>
	g.audience != null || g.initiator != null || g.maxAmount != null || g.maxPerDay != null

/**
 * Reads a use case from untrusted input (a flow snapshot, a request body). Strict: an unknown key
 * is an error, so a floor, a credential or any other setting cannot ride along.
 */
export function parseUseCase(input: unknown): UseCaseParse {
	if (!isRecord(input)) return { ok: false, error: 'A use case must be an object.' }
	const extra = unknownKey(input, USE_CASE_KEYS)
	if (extra) return { ok: false, error: `A use case has no field "${extra}".` }

	const key = typeof input.key === 'string' ? input.key : ''
	if (!KEY_RE.test(key))
		return { ok: false, error: 'The key must be lowercase letters, digits and dashes.' }
	const name = text(input.name, USE_CASE_LIMITS.nameMax)
	if (!name) return { ok: false, error: 'The name is missing or too long.' }
	const skillName = text(input.skillName, USE_CASE_LIMITS.nameMax)
	if (!skillName) return { ok: false, error: 'The playbook skill name is missing.' }

	if (!Array.isArray(input.grants) || input.grants.length === 0)
		return { ok: false, error: 'A use case needs at least one grant.' }
	if (input.grants.length > USE_CASE_LIMITS.grantsMax)
		return { ok: false, error: `At most ${USE_CASE_LIMITS.grantsMax} grants.` }
	const grants: UseCaseGrant[] = []
	const seen = new Set<string>()
	for (const raw of input.grants) {
		if (!isRecord(raw)) return { ok: false, error: 'A grant must be an object.' }
		const bad = unknownKey(raw, GRANT_KEYS)
		if (bad) return { ok: false, error: `A grant has no field "${bad}".` }
		const capability = typeof raw.capability === 'string' ? raw.capability : ''
		if (!CAPABILITY_RE.test(capability))
			return { ok: false, error: 'A grant capability is not a valid name.' }
		const rung = GRANT_RUNGS.find((r) => r === raw.rung)
		if (!rung) return { ok: false, error: `The rung of ${capability} is not on the ladder.` }
		const audience = raw.audience ?? null
		if (audience !== null && !(typeof audience === 'string' && AUDIENCES.includes(audience)))
			return { ok: false, error: `The audience of ${capability} is not known.` }
		const initiator = raw.initiator ?? null
		if (initiator !== null && !(typeof initiator === 'string' && INITIATORS.includes(initiator)))
			return { ok: false, error: `The initiator of ${capability} is not known.` }
		const maxAmount = raw.maxAmount ?? null
		if (
			maxAmount !== null &&
			!(typeof maxAmount === 'number' && Number.isFinite(maxAmount) && maxAmount >= 0)
		)
			return { ok: false, error: `The amount cap of ${capability} is not a number.` }
		const maxPerDay = raw.maxPerDay ?? null
		if (
			maxPerDay !== null &&
			!(typeof maxPerDay === 'number' && Number.isInteger(maxPerDay) && maxPerDay >= 0)
		)
			return { ok: false, error: `The daily cap of ${capability} is not a whole number.` }
		const grant: UseCaseGrant = {
			capability,
			rung,
			audience: audience as MandateAudience | null,
			initiator: initiator as MandateInitiator | null,
			maxAmount,
			maxPerDay,
		}
		if (grantNarrows(grant) && !EXCEPTION_RUNGS.includes(rung))
			return {
				ok: false,
				error: `A scoped or capped grant (${capability}) can only be Ask, Check then do or Do and tell.`,
			}
		const slot = `${capability}|${grantNarrows(grant)}|${grant.audience ?? ''}|${grant.initiator ?? ''}`
		if (seen.has(slot)) return { ok: false, error: `${capability} is granted twice.` }
		seen.add(slot)
		grants.push(grant)
	}

	if (!Array.isArray(input.checklist) || input.checklist.length === 0)
		return { ok: false, error: 'A use case needs a checklist.' }
	if (input.checklist.length > USE_CASE_LIMITS.checklistMax)
		return { ok: false, error: `At most ${USE_CASE_LIMITS.checklistMax} checklist lines.` }
	const checklist: string[] = []
	for (const raw of input.checklist) {
		const line = text(raw, USE_CASE_LIMITS.lineMax)
		if (!line) return { ok: false, error: 'A checklist line is empty or too long.' }
		checklist.push(line)
	}

	if (!Array.isArray(input.doneWhen) || input.doneWhen.length === 0)
		return { ok: false, error: 'A use case needs a done-when list.' }
	if (input.doneWhen.length > USE_CASE_LIMITS.doneWhenMax)
		return { ok: false, error: `At most ${USE_CASE_LIMITS.doneWhenMax} done-when lines.` }
	const doneWhen: DoneWhenLine[] = []
	for (const raw of input.doneWhen) {
		if (!isRecord(raw)) return { ok: false, error: 'A done-when line must be an object.' }
		const bad = unknownKey(raw, DONE_WHEN_KEYS)
		if (bad) return { ok: false, error: `A done-when line has no field "${bad}".` }
		const line = text(raw.line, USE_CASE_LIMITS.lineMax)
		const checkedBy = DONE_WHEN_CHECKERS.find((c) => c === raw.checkedBy)
		if (!line || !checkedBy)
			return {
				ok: false,
				error: 'A done-when line needs text and a checker (code, checker or you).',
			}
		doneWhen.push({ line, checkedBy })
	}

	return { ok: true, useCase: { key, name, skillName, grants, checklist, doneWhen } }
}

/** The highest rung a use case that arrives inside a flow may install. Above it, a person decides. */
export const FLOW_RUNG_CAP: CapabilityGrantRung = 'ask'

/**
 * A use case that comes from a flow was written by its publisher, not by the person installing it.
 * Its grants are cut down to the cap so a flow can never hand an agent Check then do, Do and tell or
 * Do on its own. The person raises them afterwards on the agent. Returns what was cut.
 */
export function capUseCaseForFlow(useCase: UseCase): { useCase: UseCase; capped: number } {
	const ceiling = GRANT_RUNGS.indexOf(FLOW_RUNG_CAP)
	let capped = 0
	const grants = useCase.grants.map((g) => {
		if (GRANT_RUNGS.indexOf(g.rung) <= ceiling) return g
		capped++
		return { ...g, rung: FLOW_RUNG_CAP }
	})
	return { useCase: { ...useCase, grants }, capped }
}

/** What one grant looked like before the use case wrote it, so removing the use case can put it back. */
export interface PreviousGrant {
	rung: CapabilityGrantRung
	maxAmount: number | null
	maxPerDay: number | null
	source: string
	cause: string | null
}

/** The cause a use case writes on its grants. A grant a person changed later no longer carries it. */
export const useCaseCause = (key: string): string => `use_case:${key}`

/**
 * What a use case leaves on the agent, kept on the agent so removing it is exact: the lines that
 * go in the session start and, per grant, what it replaced.
 */
export interface InstalledUseCase {
	key: string
	name: string
	installedAt: string
	installedBy: string | null
	skillId: string
	/** true when installing attached the skill; false when the agent already had it. */
	skillAttached: boolean
	checklist: string[]
	doneWhen: DoneWhenLine[]
	grants: Array<{
		capability: string
		audience: MandateAudience | null
		initiator: MandateInitiator | null
		narrows: boolean
		previous: PreviousGrant | null
	}>
}

/** Reads what a use case left on an agent from its metadata. Anything malformed is dropped. */
export function readInstalledUseCases(metadata: unknown): InstalledUseCase[] {
	if (!isRecord(metadata) || !isRecord(metadata.use_cases)) return []
	const out: InstalledUseCase[] = []
	for (const [key, raw] of Object.entries(metadata.use_cases)) {
		if (!isRecord(raw) || typeof raw.name !== 'string') continue
		if (!Array.isArray(raw.checklist) || !Array.isArray(raw.doneWhen)) continue
		out.push({
			key,
			name: raw.name,
			installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
			installedBy: typeof raw.installedBy === 'string' ? raw.installedBy : null,
			skillId: typeof raw.skillId === 'string' ? raw.skillId : '',
			skillAttached: raw.skillAttached === true,
			checklist: raw.checklist.filter((l): l is string => typeof l === 'string'),
			doneWhen: raw.doneWhen.filter(
				(d): d is DoneWhenLine =>
					isRecord(d) &&
					typeof d.line === 'string' &&
					DONE_WHEN_CHECKERS.some((c) => c === d.checkedBy),
			),
			grants: Array.isArray(raw.grants) ? (raw.grants as InstalledUseCase['grants']) : [],
		})
	}
	return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * The checklist and done-when block at the start of an agent's session, next to the grants block.
 * Pure, and made only of the use case's own lines (which parseUseCase length-limited), so no
 * customer text can reach it. Empty when the agent has no use case installed.
 */
export function buildUseCaseLine(installed: readonly InstalledUseCase[]): string {
	const withLines = installed.filter((u) => u.checklist.length > 0 || u.doneWhen.length > 0)
	if (withLines.length === 0) return ''
	const lines: string[] = []
	for (const u of withLines) {
		lines.push(`## Before you act: ${u.name}`, '')
		u.checklist.forEach((item, i) => lines.push(`${i + 1}. ${item}`))
		if (u.doneWhen.length > 0) {
			lines.push('', 'Done when:')
			for (const d of u.doneWhen)
				lines.push(`- ${d.line} (${DONE_WHEN_CHECKER_LABELS[d.checkedBy]})`)
		}
		lines.push('')
	}
	lines.push('')
	return lines.join('\n')
}

/**
 * One clean-answer count is only worth offering a step up from when the sample is large enough to
 * mean something. The rule of three: zero errors in n cases leaves about 3 divided by n as the 95
 * percent upper bound on the error rate (30 percent at 10, 15 at 20, 5 at 60, 3 at 100). ASSUMED
 * constants, kept here and nowhere else so they can change without a rebuild of anything that
 * reads them.
 */
export const STEP_UP_SAMPLE: Partial<
	Record<CapabilityGrantRung, { to: CapabilityGrantRung; clean: number }>
> = {
	ask: { to: 'check_then_do', clean: 20 },
	check_then_do: { to: 'do_and_tell', clean: 60 },
	do_and_tell: { to: 'do', clean: 100 },
}

/** The 95 percent upper bound, in percent, on the error rate after n clean answers (rule of three). */
export const errorBoundPercent = (n: number): number => (n > 0 ? Math.round((3 / n) * 100) : 100)

/** How a person saw an answer. Silence is not a yes: an answer nobody opened has no value here. */
export type SeenBy = 'card' | 'digest' | 'sample'

/** One answer on one grant, as the evidence reads it. */
export interface StepUpEvidence {
	at: string
	/** The person marked it wrong, undid it or put it back. */
	wrong: boolean
	seenBy: SeenBy | null
	/** How far the platform knows the job was done (unverified, reported, confirmed, verified). */
	doneLevel: 'unverified' | 'reported' | 'confirmed' | 'verified'
	/** Whether the checker agreed with the person, when a checker read it. */
	checkerAgreed: boolean | null
	/** The agent's model and the grant's tool tags when it happened. A change restarts the count. */
	epoch: string
}

export interface StepUpOffer {
	from: CapabilityGrantRung
	to: CapabilityGrantRung
	needed: number
	clean: number
	checkerAgreed: number
	boundPercent: number
	/** The card line: three plain numbers, said once. */
	text: string
}

/** An answer counts as clean only when nothing went wrong, a person saw it and the job is done. */
const isClean = (e: StepUpEvidence): boolean =>
	!e.wrong && e.seenBy !== null && (e.doneLevel === 'confirmed' || e.doneLevel === 'verified')

/**
 * Whether to offer a person a step up for one grant (one agent, capability and object type), and
 * with which numbers. It only offers. A person taps, and nothing rises alone.
 *
 * The count starts again after a wrong answer and after any change of epoch (the agent's model
 * changed, or a new tool tag came onto the grant). A wrong answer anywhere in the window resets it
 * even if later answers were clean.
 */
export function stepUpOffer(params: {
	rung: CapabilityGrantRung
	/** Oldest first. */
	evidence: readonly StepUpEvidence[]
	/** The agent's model and the grant's tool tags now. */
	currentEpoch: string
}): StepUpOffer | null {
	const step = STEP_UP_SAMPLE[params.rung]
	if (!step) return null
	const ordered = [...params.evidence].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
	let clean = 0
	let agreed = 0
	for (const e of ordered) {
		if (e.wrong || e.epoch !== params.currentEpoch) {
			clean = 0
			agreed = 0
			continue
		}
		if (!isClean(e)) continue
		clean++
		if (e.checkerAgreed === true) agreed++
	}
	if (clean < step.clean) return null
	const boundPercent = errorBoundPercent(clean)
	return {
		from: params.rung,
		to: step.to,
		needed: step.clean,
		clean,
		checkerAgreed: agreed,
		boundPercent,
		text: `${clean} clean answers, the checker agreed with ${agreed}. Under ${boundPercent} percent wrong, 95 percent sure. Move from ${GRANT_RUNG_LABELS[params.rung]} to ${GRANT_RUNG_LABELS[step.to]}?`,
	}
}

/**
 * The one use case that ships as the example: the person-only status changes for the Strategist.
 * An agent asks before it moves an item to a status only a person may set, and the lines say what
 * good looks like. The playbook is the workspace's own signal-bet-format skill.
 */
export const EXAMPLE_USE_CASE: UseCase = {
	key: 'person-only-status-changes',
	name: 'Person-only status changes',
	skillName: 'signal-bet-format',
	grants: [{ capability: 'status_change', rung: 'ask' }],
	checklist: [
		'Is this a status only a person may set (define to active, active to live, succeeded, failed)?',
		'Say in one line why the move is right now and what it leaves open.',
		'Ask for the move; never make it yourself.',
	],
	doneWhen: [
		{
			line: 'No person-only status was changed without a person answering the card.',
			checkedBy: 'code',
		},
		{ line: 'The card says what changes and why in plain words.', checkedBy: 'checker' },
		{ line: 'The person agrees the move was right.', checkedBy: 'you' },
	],
}
