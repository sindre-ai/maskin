/**
 * What an agent may do with an integration. One vocabulary for every place that says it:
 * the Integrations, Keychain and agent pages, the launch prompt, and the tool messages.
 * There is no write-only level: an agent that may change something may also look at it.
 *
 * Read looks. Draft prepares something a person checks in the product; where the integration
 * sends something (Gmail, Resend, LinkedIn, Slack) it sends only what a person approved. Full access
 * also sends as given, books and deletes. `read_write` is the stored value of Full access, kept so
 * no saved row changes meaning; `draft` sits between `read` and `read_write`. The level alone decides
 * sending: there is no separate send setting (apps/dev/src/lib/send-gate.ts).
 *
 * On LinkedIn, Gmail, Slack, Resend and GitHub a person can also set a level for a named group of actions
 * (LinkedIn posts, Slack deletes) in the same row. A group left alone follows the level. The groups
 * and the tools in each are in apps/dev/src/lib/integrations/tool-groups.ts.
 */
export type AgentAccessLevel = 'none' | 'read' | 'draft' | 'read_write'

export const AGENT_ACCESS_LABELS: Record<AgentAccessLevel, string> = {
	none: 'No access',
	read: 'Read',
	draft: 'Draft',
	read_write: 'Full access',
}

/** What the level means for the agent's tools, in one short clause. */
export const AGENT_ACCESS_EFFECT: Record<AgentAccessLevel, string> = {
	none: 'no tools',
	read: 'read tools only; write tools are refused',
	draft: 'prepares, a person checks it in the product',
	read_write: 'also sends, posts, books and deletes',
}

/**
 * Providers with a draft tool, so Draft is a real choice. Keep in step with DRAFT_TOOLS in
 * apps/dev/src/lib/integrations/tool-kinds.ts: the API refuses Draft on any other provider (a test
 * fails when the two differ). On Slack and LinkedIn a send tool is the draft tool: at Draft it
 * sends only what a person approved.
 */
const DRAFT_PROVIDERS: ReadonlySet<string> = new Set([
	'dinero',
	'gmail',
	'numina',
	'resend',
	'slack',
	'linkedin-unipile',
])

/** Draft is offered only where the provider has something to prepare for a person to check. */
export function providerOffersDraft(provider: string | null | undefined): boolean {
	return !!provider && DRAFT_PROVIDERS.has(provider)
}

/**
 * The sentence next to a level in a picker. Full access says what it opens on the providers where
 * that is worth knowing: Resend sends from the agent's own address, Dinero books.
 */
export function agentAccessEffectLine(level: AgentAccessLevel, provider?: string | null): string {
	const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
	if (level === 'draft' && provider !== 'dinero' && provider !== 'numina') {
		return 'Prepares, a person approves it, then it goes out'
	}
	if (level === 'read_write') {
		if (provider === 'resend') return 'Also sends from the agent’s own address, and deletes'
		if (provider === 'dinero') {
			return 'Also books vouchers and deletes. A booked voucher is only reversed by a counter-posting'
		}
	}
	return sentence(AGENT_ACCESS_EFFECT[level])
}

/** The levels a picker offers for a provider, strongest last. Draft only where it exists. */
export function agentAccessChoices(provider?: string | null): AgentAccessLevel[] {
	return providerOffersDraft(provider)
		? ['none', 'read', 'draft', 'read_write']
		: ['none', 'read', 'read_write']
}

/** The level of one named group of actions (LinkedIn posts, Slack deletes). Never none. */
export type AgentGroupLevel = 'read' | 'draft' | 'read_write'

/** The levels a picker offers for one action group: Draft only where the group has a draft path. */
export function agentGroupLevelChoices(draft: boolean): AgentGroupLevel[] {
	return draft ? ['read', 'draft', 'read_write'] : ['read', 'read_write']
}

/** The sentence next to a level in a group picker: what it does for the actions in that group. */
export function agentGroupEffectLine(level: AgentGroupLevel): string {
	if (level === 'read') return 'Looks only. These actions are refused'
	if (level === 'draft') return 'Prepares, a person approves it, then it goes out'
	return 'Does it directly, with no approval'
}
