import { STEP_UP_SAMPLE, type StepUpEvidence, loadStepUpEvidence, stepUpOffer } from '@mandat/api'
import type { Database } from '@maskin/db'
import type { CapabilityGrantRung } from '@maskin/db/schema'
import { logger } from '../logger'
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

/** The same read, from the database. The page builder awaits it before it composes the cards. */
export type LoadStepUpEvidenceAsync = (agentId: string, capability: string) => Promise<StepUpSource>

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

/**
 * Whether a grant could be offered a step the page can save: its rung has a step in
 * STEP_UP_SAMPLE (the thresholds stay there) and the thing accepts that step's rung. Only these
 * grants are read, so a page with many agents does not run the loader for grants that can never
 * show a card.
 */
function couldStepUp(grant: PageGrant, thing: PageThing): boolean {
	const step = STEP_UP_SAMPLE[RUNG_OF_PAGE[grant.rung]]
	return step !== undefined && thing.only.includes(PAGE_OF_RUNG[step.to])
}

/** How many grants are read at once. Each read is a handful of queries, so keep the pool free. */
const READS_AT_ONCE = 6

/**
 * Reads the evidence for every grant that could step up and hands back the plain lookup that
 * stepUpsFor takes. The card's own code stays synchronous; only this loading step waits. A grant
 * whose read fails has no evidence, so no card shows for it: a number with no source is not shown.
 */
export async function prefetchStepUpEvidence(
	grants: readonly PageGrant[],
	things: readonly PageThing[],
	load: LoadStepUpEvidenceAsync,
): Promise<LoadStepUpEvidence> {
	const thingById = new Map(things.map((t) => [t.id, t]))
	const wanted = new Map<string, { agentId: string; capability: string }>()
	for (const g of grants) {
		const thing = thingById.get(g.thing)
		if (!thing || !couldStepUp(g, thing)) continue
		wanted.set(`${g.agent}|${thing.capability}`, { agentId: g.agent, capability: thing.capability })
	}
	const sources = new Map<string, StepUpSource>()
	const todo = [...wanted.entries()]
	for (let i = 0; i < todo.length; i += READS_AT_ONCE) {
		await Promise.all(
			todo.slice(i, i + READS_AT_ONCE).map(async ([key, w]) => {
				try {
					sources.set(key, await load(w.agentId, w.capability))
				} catch (err) {
					logger.warn('Could not read the answers a person saw, so no step-up is offered', {
						agentId: w.agentId,
						capability: w.capability,
						error: err instanceof Error ? err.message : String(err),
					})
				}
			}),
		)
	}
	return (agentId, capability) =>
		sources.get(`${agentId}|${capability}`) ?? { evidence: [], currentEpoch: '' }
}

/**
 * The real source for the access page: the answers a person saw for one grant, read from the
 * decision record by the loader in modules/mandat. The grant's key is the thing's capability
 * (tool:<provider>), which is also the kind the gate records on a tool call, so a grant on the page
 * and its rows meet. The object type is left open: a tool call is not about one type of object.
 *
 * toolTagsAddedAt is left empty on purpose: nothing records when a tool tag came onto a grant
 * (tags are worked out from the tool names in code, tool-tags.ts, with no history). The model
 * change and a wrong answer still restart the count. When tag history exists, pass it here.
 */
export function stepUpEvidenceFromDb(db: Database, workspaceId: string): LoadStepUpEvidenceAsync {
	return (agentId, capability) =>
		loadStepUpEvidence(db, { workspaceId, agentId, capability, objectType: null })
}
