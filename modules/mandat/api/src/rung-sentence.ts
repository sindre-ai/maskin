import type { CapabilityGrantRung } from '@maskin/db/schema'
import { GRANT_RUNG_LABELS } from './grants'

/**
 * The one sentence that says what a rung means for one agent and one thing. The Who may sheet, the
 * toast and every For You card (Ask, Cancel, Access, Digest) use this string, so a person reads
 * the same words wherever the question comes up. It is composed from the grant, never typed per
 * surface. Pure: no database, no clock. It names only the agent, a verb phrase and a limit, so no
 * customer text can reach it.
 *
 * Words come from the access page design (Copy, "The sentence, by rung").
 */

/** Minutes a person has to cancel at Check then do. The same default the hold uses. */
export const CANCEL_WINDOW_MINUTES = 15

export interface RungSentenceInput {
	/** The agent's name. */
	agent: string
	/** What the agent does, as a verb phrase: "send email", "post on LinkedIn". */
	verb: string
	rung: CapabilityGrantRung
	/** A daily count limit on the grant, when it has one. */
	perDay?: number | null
	/** True when a hard floor still asks a person at this rung. */
	floorsAsk?: boolean
	/** The cancel window for this hold, when it is not the default. */
	windowMinutes?: number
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
			return `${agent} will prepare to ${verb} and wait for your yes each time.`
		case 'check_then_do':
			return join(
				`${agent} will now ${verb} after a check, with ${input.windowMinutes ?? CANCEL_WINDOW_MINUTES} minutes for you to cancel.`,
			)
		case 'do_and_tell':
			return join(`${agent} will now ${verb} without asking, and list it in your daily summary.`)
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
