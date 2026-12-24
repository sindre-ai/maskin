import { type StepUpEvidence, stepUpOffer } from '@mandat/api'
import type { CapabilityGrantRung } from '@maskin/db/schema'
import type { PageGrant, PageRung, PageThing } from './grants-page'

/**
 * The step-up card's numbers, per grant. The step-up function (stepUpOffer, thresholds in
 * STEP_UP_SAMPLE) decides whether to offer and says how many answers were clean; this only picks
 * the grants to ask about and trims what the card may show. It offers and nothing more: a rung
 * changes only when a person taps, through the same save as any other rung change.
 *
 * A number with no source is not shown. With no evidence rows there is no offer at all, so the
 * card is absent rather than reading 0 of 0.
 */

/** One grant's answers a person saw, oldest first, and the epoch they must belong to. */
export interface StepUpSource {
	evidence: readonly StepUpEvidence[]
	/** The agent's model and the grant's tool tags now. */
	currentEpoch: string
}

/** Reads the answers for one grant (agent and capability). The feed task supplies the real one. */
export type LoadStepUpEvidence = (agentId: string, capability: string) => StepUpSource

/** No feed yet: nothing was seen, so nothing is offered. */
export const noStepUpEvidence: LoadStepUpEvidence = () => ({ evidence: [], currentEpoch: '' })

export interface PageStepUp {
	agent: string
	thing: string
	to: PageRung
	/** Answers a person saw that nothing went wrong with since the count last restarted. */
	clean: number
	/** How many of those the checker agreed with. Null when no checker ran: no number, no tile. */
	checkerAgreed: number | null
	/** The 95 percent upper bound on the share of answers that are wrong, in percent. */
	boundPercent: number
}

const PAGE_OF_RUNG: Record<CapabilityGrantRung, PageRung> = {
	off: 'off',
	read: 'read',
	ask: 'ask',
	check_then_do: 'check',
	do_and_tell: 'tell',
	do: 'do',
}

const RUNG_OF_PAGE = Object.fromEntries(
	Object.entries(PAGE_OF_RUNG).map(([rung, page]) => [page, rung]),
) as Record<PageRung, CapabilityGrantRung>

export function stepUpsFor(
	grants: readonly PageGrant[],
	things: readonly PageThing[],
	load: LoadStepUpEvidence,
): PageStepUp[] {
	const thingById = new Map(things.map((t) => [t.id, t]))
	const out: PageStepUp[] = []
	for (const g of grants) {
		const thing = thingById.get(g.thing)
		if (!thing) continue
		const source = load(g.agent, thing.capability)
		const offer = stepUpOffer({
			rung: RUNG_OF_PAGE[g.rung],
			evidence: source.evidence,
			currentEpoch: source.currentEpoch,
		})
		if (!offer) continue
		const to = PAGE_OF_RUNG[offer.to]
		// Only a rung the page can save on this thing. A tool call cannot yet be held for Check then
		// do or Do and tell, so those steps are not offered on a tool.
		if (!thing.only.includes(to)) continue
		out.push({
			agent: g.agent,
			thing: g.thing,
			to,
			clean: offer.clean,
			checkerAgreed: source.evidence.some((e) => e.checkerAgreed !== null)
				? offer.checkerAgreed
				: null,
			boundPercent: offer.boundPercent,
		})
	}
	return out
}
