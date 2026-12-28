import { GATEWAY_PROVIDERS } from './mcp-gateway'

/**
 * Where every provider that has a tool server is gated, and what the gate cannot reach. Three ways
 * a call can be seen, and one honest list for the rest. A provider with a tool server must be in
 * exactly one of them (gate-coverage.test.ts fails otherwise), so a new provider cannot slip past
 * all three paths unnoticed.
 *
 *  1. Gateway: a hosted server Maskin fronts. The agent never holds its token (mcp-gateway.ts,
 *     GATEWAY_PROVIDERS, routes/integrations-gateway.ts).
 *  2. Hosted: a server Maskin runs itself, gated in-process with toolGateFor
 *     (routes/integrations-<provider>-mcp.ts).
 *  3. Proxy: a server that must reach the provider from inside the container (GitHub needs its
 *     token for git itself). The token stays in Maskin and every request goes through
 *     routes/github-proxy.ts (mandates spec, task 11).
 *  4. Cannot reach: listed below with the reason, and shown to a person as a limit.
 *
 * A server a workspace adds itself goes down path 1 when it is HTTP at a public address
 * (custom-mcp.ts, isGatewayable) and otherwise lands in the limits below.
 */

/** Servers Maskin hosts and gates in-process. Each one's route calls toolGateFor. */
export const HOSTED_GATED_PROVIDERS: ReadonlySet<string> = new Set([
	'deepdots',
	'google-drive',
	'google-meet',
	'google-search-console',
	'icloud',
	'linkedin-unipile',
	'microsoft',
	'slack',
	'wordpress-self-hosted',
	'youtube',
])

/** Servers Maskin fronts through its own proxy, which holds the provider token. */
export const PROXIED_GATED_PROVIDERS: ReadonlySet<string> = new Set(['github'])

/** The route file that serves a hosted provider's tools. */
export function hostedRouteFile(provider: string): string {
	return `routes/integrations-${provider}-mcp.ts`
}

/** One thing the gate cannot see, in words a person can read. */
export interface GateLimit {
	id: string
	/** Short name for a list. */
	label: string
	/** What is not covered and why, in plain words. */
	detail: string
	/** What a person can still do about it. */
	instead: string
}

/**
 * What the gate cannot reach today. The page and the gate publish this list as it stands, so the
 * page never claims more than the code does. Remove an entry only when the path really is gated.
 */
export const GATE_LIMITS: readonly GateLimit[] = [
	{
		id: 'saved-keys',
		label: 'Saved keys',
		detail:
			'A saved key is put in the container as an environment variable. Maskin cannot tell which service it belongs to, so it cannot tell a read from a write.',
		instead: 'A saved key is on or off for an agent. Nothing finer.',
	},
	{
		id: 'shell-commands',
		label: 'Shell commands',
		detail: 'A command the agent runs in its own container does not pass through Maskin.',
		instead: 'None. What an agent can reach from its container is set by what the container holds.',
	},
	{
		id: 'command-line-servers',
		label: 'Command-line tool servers',
		detail:
			'A tool server a workspace adds that runs a command starts inside the container as written. It never reaches Maskin, so its tools cannot be told apart.',
		instead: 'Allow or refuse the whole server when the session starts.',
	},
	{
		id: 'private-address-servers',
		label: 'Tool servers at a private address',
		detail:
			'A tool server whose address only resolves from inside the container (a placeholder, a private network or a bare name) cannot be reached from Maskin.',
		instead: 'Allow or refuse the whole server when the session starts.',
	},
]

/** Providers with a tool server that no path can gate, with the limit that names them. */
export const CANNOT_REACH_PROVIDERS: ReadonlyMap<string, GateLimit['id']> = new Map()

export type GatePath = 'gateway' | 'hosted' | 'proxy' | 'cannot_reach'

/** The paths a provider is on. A provider with a tool server must have exactly one. */
export function gatePathsOf(provider: string): GatePath[] {
	const paths: GatePath[] = []
	if (GATEWAY_PROVIDERS.has(provider)) paths.push('gateway')
	if (HOSTED_GATED_PROVIDERS.has(provider)) paths.push('hosted')
	if (PROXIED_GATED_PROVIDERS.has(provider)) paths.push('proxy')
	if (CANNOT_REACH_PROVIDERS.has(provider)) paths.push('cannot_reach')
	return paths
}
