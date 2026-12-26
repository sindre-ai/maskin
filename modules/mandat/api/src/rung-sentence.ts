import type { CapabilityGrantRung } from '@maskin/db/schema'
import { GRANT_RUNG_LABELS } from './grants'
import { ruleSentence } from './rule-sentence'

/**
 * The one sentence that says what a rung means for one agent and one thing. The three rungs the
 * Who may sheet prints as rules (Ask, Check then do, Do and tell) are composed by ruleSentence, the
 * sheet's own function, so a card and the sheet say the same words. Only Off, Read and Do, which
 * the sheet does not print as rules, have their words here. It is composed from the grant, never
 * typed per surface. Pure: no database, no clock. It names only the agent, a verb phrase and a limit, so no
 * customer text can reach it.
 *
 * Words come from the access page design (Copy, "The sentence, by rung").
 */

export interface RungSentenceInput {
	/** The agent's name. */
	agent: string
	/** What the agent does, as a verb phrase: "send email", "use Gmail". For Off, Read and Do. */
	verb: string
	/** The thing as the Who may sheet names it: "Email", "LinkedIn post". For the sheet's rungs. */
	kindLabel: string
	rung: CapabilityGrantRung
	/** A daily count limit on the grant, when it has one. */
	perDay?: number | null
	/** True when a hard floor still asks a person at Do. */
	floorsAsk?: boolean
}

const FLOORS_STILL_ASK = 'Floors still ask you.'

/** The sentence for the rung, in the page's words. */
export function rungSentence(input: RungSentenceInput): string {
	const { agent, verb, rung } = input
	const limit = input.perDay != null ? `Up to ${input.perDay} a day.` : ''
	const tail = [input.floorsAsk ? FLOORS_STILL_ASK : '', limit].filter(Boolean).join(' ')
	const join = (body: string) => (tail ? `${body} ${tail}` : body)
	switch (rung) {
		case 'off':
			return `${agent} will no longer ${verb}. Takes effect now.`
		case 'read':
			return `${agent} will only look. It changes nothing.`
		case 'ask':
		case 'check_then_do':
		case 'do_and_tell':
			return ruleSentence({
				agentName: agent,
				kindLabel: input.kindLabel,
				tier: rung,
				audience: null,
				initiator: null,
				maxPerDay: input.perDay ?? null,
			})
		case 'do':
			return join(`${agent} will now ${verb} without asking and without a note.`)
	}
}

/** The line a card puts under its title: where the row stands now. "Email is on Ask for Sam." */
export function rungStandingLine(input: {
	thing: string
	agent: string
	rung: CapabilityGrantRung
}): string {
	return `${input.thing} is on ${GRANT_RUNG_LABELS[input.rung]} for ${input.agent}.`
}
