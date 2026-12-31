import { trackFlowStep } from './flow-events'

/** The draft kind a person signs off by hand: the only kind counted in the product_compliance flow. */
export const COMPLIANCE_DECLARATION_KIND = 'compliance_declaration'

/**
 * A person accepting or turning down a draft declaration, as one `flow_step` of the
 * product_compliance flow. The draft's object id is the flow_id, so a draft counts once
 * however often it is approved again. Any other draft kind (email, LinkedIn, Slack, posts)
 * sends nothing. Ids and step names only, never declaration text. Best-effort: never throws.
 */
export function trackDraftDecision(p: {
	kind: string
	step: 'draft_accepted' | 'draft_rejected'
	workspaceId: string
	actorId: string
	objectId: string
}): Promise<void> {
	if (p.kind !== COMPLIANCE_DECLARATION_KIND) return Promise.resolve()
	return trackFlowStep({
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		flow: 'product_compliance',
		step: p.step,
		flowId: p.objectId,
	})
}
