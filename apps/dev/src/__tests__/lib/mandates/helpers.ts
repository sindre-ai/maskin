import type { ActionDescription, MandateRowInput } from '../../../lib/mandates/types'

export const AGENT = 'agent-1'

export function describeAction(overrides: Partial<ActionDescription> = {}): ActionDescription {
	return {
		agentId: AGENT,
		kind: 'email',
		write: true,
		audience: 'existing_thread',
		initiator: 'person',
		ownWork: false,
		floor: null,
		viaDraft: true,
		approvalPath: true,
		...overrides,
	}
}

export function row(overrides: Partial<MandateRowInput> = {}): MandateRowInput {
	return {
		id: 'row-1',
		agentId: null,
		kind: 'email',
		audience: null,
		initiator: null,
		tier: 'ask',
		source: 'person',
		...overrides,
	}
}
