/**
 * Every code path that answers an access question or refuses a call, and how it reaches the one
 * resolver. This is the guard for the whole bet: the spec rests on this list being complete. The
 * test (__tests__/lib/mandates/doors.test.ts) scans apps/dev/src for the calls that decide or hold
 * and fails when a file calls one and is not listed here, or a file listed here no longer does.
 *
 * via:
 *   resolver      asks resolveToolAccess (lib/mandates/resolve-tool.ts) once per call
 *   send_gate     asks decideSend, which reads the level and then the ceilings of the resolver
 *   object_write  asks holdAgentObjectWrite, which asks resolveObjectWriteRung (grants, then ceilings)
 *   stop_only     a door that only asks whether the agent is stopped (no tool call to describe)
 *   the_resolver  the resolver's own code
 *   definition    defines the function other doors ask, and decides nothing by itself
 */
export type DoorVia =
	| 'resolver'
	| 'send_gate'
	| 'object_write'
	| 'stop_only'
	| 'the_resolver'
	| 'definition'

export interface Door {
	/** What the path is, in plain words. */
	door: string
	via: DoorVia
	/** The one decision record it writes when it refuses: where that happens. */
	refuses: string
}

/** Keys are paths under apps/dev/src. */
export const DOORS: Readonly<Record<string, Door>> = {
	'lib/integrations/tool-gate.ts': {
		door: 'Hosted tool servers (every provider that registers its tools through gateMcpServer)',
		via: 'resolver',
		refuses:
			'A tool the level does not allow answers with a refusal and a record (recordLevelRefusal). A write asks the resolver: refuse, hold or allow.',
	},
	'routes/integrations-gateway.ts': {
		door: 'The gateway for connected providers and added public tool servers, also for an agent’s own key from a harness outside Maskin',
		via: 'resolver',
		refuses:
			'Every refusal writes a record (recordLevelRefusal for a level or a tool rule, the resolver for a rule, hold or stop). Resend send tools ask the send gate.',
	},
	'lib/integrations/github-proxy.ts': {
		door: 'The GitHub proxy used by the agent container for git and API calls',
		via: 'resolver',
		refuses: 'A write the level refuses writes a record; a write asks the resolver.',
	},
	'routes/pilot-gate.ts': {
		door: 'The pilot check the Maskin tool server and the container relay ask',
		via: 'stop_only',
		refuses:
			'Asks whether the agent is stopped, then the flow stage (a ceiling that holds an outbound call in pilot).',
	},
	'lib/send-gate.ts': {
		door: 'Every send: Slack, LinkedIn, Gmail, Resend, Microsoft, scheduled posts, held-send release',
		via: 'send_gate',
		refuses:
			'A send the ceilings lower writes a record (recordProtectionStop). A send a level refuses is refused by the tool with its own words.',
	},
	'lib/integrations/providers/slack/mcp-server.ts': {
		door: 'Slack sends',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'lib/integrations/providers/linkedin-unipile/mcp-server.ts': {
		door: 'LinkedIn sends',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'lib/integrations/providers/microsoft/send.ts': {
		door: 'Microsoft mail sends',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'routes/integrations-gmail.ts': {
		door: 'Gmail sends',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'routes/integrations-resend.ts': {
		door: 'Resend sends from an own address',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'handlers/publish-due-posts.ts': {
		door: 'Scheduled posts that go out on their own',
		via: 'send_gate',
		refuses: 'Through the send gate.',
	},
	'lib/held-sends/release.ts': {
		door: 'A held send waiting to go out: asked again at release, so a stop keeps it from going',
		via: 'send_gate',
		refuses: 'Through the send gate: a stopped agent’s send goes back to Ask, it is not released.',
	},
	'lib/held-sends/tool-call.ts': {
		door: 'A delayed Dinero call waiting to go out: asked again at release, so a stop keeps it from going',
		via: 'stop_only',
		refuses:
			'recheckToolCall reads the stop, the level and the caps again: a stopped or tightened agent’s call goes back to Ask, it is not replayed.',
	},
	'lib/mandates/agent-limits.ts': {
		door: 'Activity today for one agent: reads whether it is stopped to show Paused, and decides nothing',
		via: 'stop_only',
		refuses: 'Decides nothing by itself: it only reports the stop the resolver already holds.',
	},
	'lib/object-write-check.ts': {
		door: 'An agent’s risky object writes (status change, archive, delete, editing others’ work)',
		via: 'object_write',
		refuses: 'resolveObjectWriteRung writes a record when a ceiling lowers the answer.',
	},
	'routes/objects.ts': {
		door: 'PATCH, bulk update and delete of objects',
		via: 'object_write',
		refuses: 'Calls holdAgentObjectWrite before the transaction.',
	},
	'routes/installed-loops.ts': {
		door: 'Uninstalling a flow (a delete of its flow object)',
		via: 'object_write',
		refuses: 'Calls holdAgentObjectWrite before the transaction.',
	},
	'lib/mandates/stop-guard.ts': {
		door: 'Every other write an agent makes through the API (create, comment, file, edge)',
		via: 'stop_only',
		refuses: 'A stopped agent’s write is refused with a 403 and the words of the stop.',
	},
	'lib/mandates/resolve-tool.ts': {
		door: 'The resolver for a tool call',
		via: 'the_resolver',
		refuses: 'recordRefusal, deduped by agent, door, tool, outcome and cause.',
	},
	'lib/mandates/resolver.ts': {
		door: 'The resolver’s state and ceilings',
		via: 'the_resolver',
		refuses: 'recordProtectionStop.',
	},
	'lib/mandates/tool-call.ts': {
		door: 'Today’s pure decision for a tool call',
		via: 'definition',
		refuses: 'Decides nothing by itself.',
	},
	'lib/pilot-hold.ts': {
		door: 'The hold: a card, an approval, a repeated call',
		via: 'definition',
		refuses: 'Writes the flow_gate_refused event the card hangs on.',
	},
}
