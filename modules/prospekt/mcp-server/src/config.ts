/** Settings, all from the environment. Nothing is read from a request except the caller ids. */

export interface Config {
	/** The one secret every request must carry. Empty means the server refuses everything. */
	accessSecret: string
	/** Register feed address. Plain http is what Virk documents, so https can be set here. */
	cvrBaseUrl: string
	cvrUsername: string
	cvrPassword: string
	posthogKey: string
	posthogHost: string
}

type Env = Record<string, string | undefined>

export function loadConfig(env: Env = process.env): Config {
	return {
		accessSecret: env.ACCESS_SECRET?.trim() ?? '',
		cvrBaseUrl: (env.CVR_BASE_URL?.trim() || 'http://distribution.virk.dk').replace(/\/+$/, ''),
		cvrUsername: env.CVR_USERNAME?.trim() ?? '',
		cvrPassword: env.CVR_PASSWORD ?? '',
		posthogKey: env.POSTHOG_API_KEY?.trim() ?? '',
		posthogHost: (env.POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com').replace(/\/+$/, ''),
	}
}
