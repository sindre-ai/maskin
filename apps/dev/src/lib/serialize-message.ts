import {
	messagePlanSchema,
	messageProposedEditSchema,
	messageRelaySchema,
	messageSourcesSchema,
} from '@maskin/shared'
import { serialize } from './serialize'

/**
 * A chat message for the response: the usual serialization plus `plan`, `proposed_edit` and
 * `sources` as typed fields when the metadata carries a block this server knows. A block that is
 * missing, malformed or in a version the server does not know is left out, so a message
 * without any returns none of these fields and the metadata is returned as it was stored.
 */
export function serializeMessage<T extends Record<string, unknown>>(record: T) {
	const base = serialize(record)
	const metadata = record.metadata
	if (!metadata || typeof metadata !== 'object') return base
	const { plan, proposed_edit: proposedEdit, relay, sources } = metadata as Record<string, unknown>
	// A message the support-chat relay copied from the other side shows its real sender's name, set
	// by the server at copy time (metadata.relay is stripped from everything a client sends).
	const relayName = messageRelaySchema.safeParse(relay)
	const shownAs = relayName.success ? { actorName: relayName.data.sender_name } : {}
	const parsedPlan = plan === undefined ? null : messagePlanSchema.safeParse(plan)
	const parsedEdit =
		proposedEdit === undefined ? null : messageProposedEditSchema.safeParse(proposedEdit)
	const parsedSources = sources === undefined ? null : messageSourcesSchema.safeParse(sources)
	return {
		...base,
		...shownAs,
		...(parsedPlan?.success ? { plan: parsedPlan.data } : {}),
		...(parsedEdit?.success ? { proposed_edit: parsedEdit.data } : {}),
		...(parsedSources?.success ? { sources: parsedSources.data } : {}),
	}
}
