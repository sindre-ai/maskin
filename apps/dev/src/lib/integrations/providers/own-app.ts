/**
 * Providers that sign in through an app Maskin owns at the vendor, or that need the vendor to approve
 * Maskin first. Offered
 * only once the vendor's app id is set on the server (see providerAppReady).
 */
export const OWN_APP_PROVIDERS = [
	'hubspot',
	'asana',
	'docusign',
	'figma',
	'dropbox',
	'intercom',
	'pipedrive',
	'ramp',
	'squarespace',
	'xero',
	'wordpress',
	// Both sign in through a Maskin-owned app at the vendor (MICROSOFT_CLIENT_ID for
	// the Azure DevOps MCP, ZOOM_CLIENT_ID for Zoom's own MCP server).
	'azure-devops',
	'zoom',
] as const

/** True when the server has a non-blank value for the vendor's app id. */
export const appIdIsSet = (
	clientIdEnv: string,
	env: Record<string, string | undefined> = process.env,
): boolean => !!env[clientIdEnv]?.trim()
