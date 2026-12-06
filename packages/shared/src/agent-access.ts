/**
 * What an agent may do with an integration. One vocabulary for every place that says it:
 * the Integrations, Keychain and agent pages, the launch prompt, and the tool messages.
 * There is no write-only level: an agent that may change something may also look at it.
 *
 * `draft` prepares something a person checks (a Gmail draft) and never books or deletes. Where the
 * integration sends something (Gmail, Resend, LinkedIn, Slack) it sends only what a person approved.
 * `read_write` is the risky level (shown as Full), which is why agents only get `read` by default;
 * it sends as given. The level alone decides sending: there is no separate send setting
 * (apps/dev/src/lib/send-gate.ts).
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
	read_write: 'Read & write',
}

/** What the level means for the agent's tools, in one short clause. */
export const AGENT_ACCESS_EFFECT: Record<AgentAccessLevel, string> = {
	none: 'no tools',
	read: 'read tools only; write tools are refused',
	draft: 'read tools and drafts a person checks; anything that sends, books or deletes is refused',
	read_write: 'all tools',
}
