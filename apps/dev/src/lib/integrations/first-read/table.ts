import { GATEWAY_PROVIDERS } from '../mcp-gateway'
import { FIRST_READ_MESSAGES } from './messages'

/**
 * How each provider is read once, right after it connects. Every provider that can be connected
 * has exactly one entry (table.test.ts fails if a provider is missing).
 *
 *  - posthog: the event count of the pinned project (posthog/first-data-check.ts), wording kept.
 *  - deepdots: the first page of topics, through Deepdots' own API.
 *  - mcp_discovered: the provider's hosted tool server. The first tool that is a read by the
 *    provider's own classification and needs no arguments is called with none. If the server has
 *    none, the result is not_checked: the read needs something we cannot pick for the customer.
 *  - not_checked: Maskin serves these tools itself, or the read needs a customer choice. The
 *    reason is the plain sentence the screen shows.
 */
export type FirstReadEntry =
	| { via: 'posthog' }
	| { via: 'deepdots' }
	| { via: 'mcp_discovered' }
	| { via: 'not_checked'; reason: (label: string) => string }

const ownServer: FirstReadEntry = { via: 'not_checked', reason: FIRST_READ_MESSAGES.ownServer }

/** Providers that are not on the gateway. Each one is served by Maskin itself or is not a tool server. */
const NOT_GATEWAY: Record<string, FirstReadEntry> = {
	deepdots: { via: 'deepdots' },
	slack: ownServer,
	'google-drive': ownServer,
	'google-meet': ownServer,
	'google-search-console': ownServer,
	youtube: ownServer,
	'linkedin-unipile': ownServer,
	microsoft: ownServer,
	'wordpress-self-hosted': ownServer,
	skjald: ownServer,
	// A stdio server inside the session that also needs the token for git itself.
	github: ownServer,
	// A server the customer typed in: it has its own probe when it is added.
	'custom-mcp': { via: 'not_checked', reason: FIRST_READ_MESSAGES.notReadable },
}

export const FIRST_READ_TABLE: Readonly<Record<string, FirstReadEntry>> = {
	...Object.fromEntries(
		[...GATEWAY_PROVIDERS].map((name): [string, FirstReadEntry] => [
			name,
			{ via: 'mcp_discovered' },
		]),
	),
	...NOT_GATEWAY,
	posthog: { via: 'posthog' },
}

/** The entry for a provider. A provider with no entry is not checked, never silently passed. */
export function firstReadEntryFor(provider: string): FirstReadEntry {
	return FIRST_READ_TABLE[provider] ?? { via: 'not_checked', reason: FIRST_READ_MESSAGES.ownServer }
}
